// Claim intake rules. Pure functions: no I/O, so they are unit-testable and identical in Node and Workers.
// Ported from Code.gs doPost. Differences, by owner decision (28 Nov 2026):
//  - No emails in the Sheet. An optional email goes to the accounts database (Supabase) only.
//  - Until sign-in launches nobody is confirmed, so every claim is anonymous in the Sheet and a typed
//    display name is not shown (it would let anyone post as a named researcher). It is kept for the editor.
//  - First-hand accounts need an email for the editor to follow up, and are always held for review.
export const isTrue = v => String(v).toUpperCase() === 'TRUE';
export const INTERESTS = ['none', 'worked_on', 'financial'];
const PRIMARY_DOMAINS = [
  'sothebys.com', 'christies.com', 'bonhams.com', 'phillips.com', 'ha.com', 'drouot.com',
  'joopiter.com', 'kollerauktionen.ch', 'courtlistener.com', 'uscourts.gov', 'doi.org',
];
const LIMITS = { new_value: 500, note: 1000, interest_detail: 300, display: 60, source_url: 600 };
export const fail = (error, status = 400) => ({ ok: false, status, error });

// Leading characters that spreadsheet programs treat as a formula when someone opens a CSV download.
const FORMULA_START = /^[=+@\t\r]/;

export function normalise(b) {
  const s = (v, n) => String(v ?? '').trim().slice(0, n);
  const kind = b.kind === 'first_hand' ? 'first_hand' : b.kind === 'link_drop' ? 'link_drop' : 'sourced';
  return {
    tab: s(b.tab, 40), record_id: s(b.record_id, 120), field: s(b.field, 60), kind,
    new_value: s(b.new_value, LIMITS.new_value + 1), source_url: s(b.source_url, LIMITS.source_url + 1),
    note: s(b.note, LIMITS.note), email: s(b.email, 200).toLowerCase(), display: s(b.display, LIMITS.display),
    interest_type: String(b.interest_type ?? ''), interest_detail: s(b.interest_detail, LIMITS.interest_detail),
    turnstile_token: String(b.turnstile_token ?? ''),
  };
}

// ctx: { fields: Fields rows, table: rows of b.tab, claims: Claims rows, sources: Sources rows, sales, calendar, cfg, now }
export function validate(b, ctx) {
  if (!INTERESTS.includes(b.interest_type)) return fail('Say what your connection to this specimen is. "None" is a fine answer.');
  if (b.new_value.length > LIMITS.new_value) return fail('That is too long for one field.');
  if (b.source_url.length > LIMITS.source_url) return fail('That link is too long.');
  if (b.source_url && !/^https?:\/\/[^\s/]+\.[^\s]+$/.test(b.source_url)) return fail('The source should be a full link.');
  if (b.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(b.email)) return fail('That does not look like an email address.');
  for (const k of ['new_value', 'note', 'display', 'interest_detail']) if (FORMULA_START.test(b[k])) return fail('Please do not start a field with =, +, @ or a tab.');

  let field = null, target = null, old = '';
  if (b.kind !== 'link_drop') {
    field = ctx.fields.find(f => f.tab === b.tab && f.column === b.field);
    // Only public, claimable fields; a non-public field cannot be probed or corrected from the site.
    if (!field || !isTrue(field.claimable) || !isTrue(field.public)) return fail('That field cannot be corrected here.');
    const idKey = Object.keys(ctx.table[0] || {}).find(k => k !== '_row');
    target = ctx.table.find(r => String(r[idKey]) === b.record_id && isTrue(r.publish));
    if (!target) return fail('Record not found.', 404);
    old = target[b.field] ?? '';
    if (!b.new_value) return fail('Say what it should be.');
    if (String(old) === b.new_value) return fail('That is what it already says.');
    if (!b.source_url && isTrue(field.link_required)) return fail('This field needs a source link, whoever you are.');
    if (!b.source_url && !(b.kind === 'first_hand' && b.interest_type === 'worked_on' && isTrue(field.first_hand_allowed)))
      return fail('Add a source link. Only people who worked on the specimen can post a first-hand account without one.');
    if (b.kind === 'first_hand' && !b.email) return fail('First-hand accounts need an email address so an editor can follow up. It is never shown.');
  } else if (!b.source_url) return fail('Paste a link.');

  const risk = field ? field.risk || 'medium' : 'medium';
  const namesPerson = b.tab === 'Entities' && target && target.kind === 'person';
  const held = (field && isTrue(field.hold_until_reviewed)) || namesPerson || b.kind !== 'sourced';
  const checks = [];
  if (b.source_url) checks.push(sourceIsPrimary(b.source_url, ctx.sources) ? 'primary_source' : 'secondary_source');
  if (target && inSaleWindow(target, ctx, Number(ctx.cfg.sale_window_days || 30))) checks.push('SALE_WINDOW');
  if (b.interest_type === 'financial' && risk === 'high') checks.push('NEEDS_SECOND_REVIEWER');
  if (b.interest_type !== 'none') checks.push('DECLARED_INTEREST');
  if (b.kind === 'first_hand') checks.push('FIRST_HAND_UNVERIFIED_CONTACT');
  if (ctx.claims.some(r => r.tab === b.tab && String(r.record_id) === b.record_id && r.field === b.field && String(r.new_value) === b.new_value && ['proposed', 'held'].includes(r.status)))
    checks.push('DUPLICATE_OF_OPEN_CLAIM');
  return { ok: true, old, risk, held, checks, target };
}

// A canonical HTTP(S) DNS hostname, or null. Reject URL parser repairs and all userinfo,
// including empty credentials, so callers can reuse this without trusting malformed links.
export function sourceHostname(url) {
  if (typeof url !== 'string' || /[\s\\\u0000-\u001f\u007f]/u.test(url)) return null;
  const authority = url.match(/^https?:\/\/([^/?#]+)/i)?.[1];
  if (!authority || authority.includes('@')) return null;
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
    const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (!hostname || hostname.length > 253 || !hostname.split('.').every(label =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
    return hostname;
  } catch {
    return null;
  }
}

export function sourceIsPrimary(url, sources) {
  const m = sources.find(s => s.url === url);
  if (m) return isTrue(m.primary);
  const hostname = sourceHostname(url);
  if (!hostname) return false;
  return PRIMARY_DOMAINS.some(domain => hostname === domain || hostname.endsWith(`.${domain}`)) ||
    hostname.endsWith('.gov') || hostname.endsWith('.edu');
}
function inSaleWindow(target, ctx, days) {
  const sid = target.specimen_id;
  if (!sid) return false;
  const since = ctx.now - days * 86400000;
  return ctx.calendar.some(r => r.specimen_id === sid && r.status !== 'result recorded') ||
    ctx.sales.some(r => r.specimen_id === sid && (t => !isNaN(t) && t > since)(Date.parse(String(r.date))));
}

// CLM-YYMMDD-XXXX: unique without reading the tab, so two claims at once cannot collide.
export function claimId(now, rand) {
  const d = new Date(now).toISOString();
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return `CLM-${d.slice(2, 4)}${d.slice(5, 7)}${d.slice(8, 10)}-${[...rand].slice(0, 4).map(x => A[x % A.length]).join('')}`;
}

// Value written back to the record: numbers stay numbers, so Dashboard sums keep working.
export function typedValue(v, current, column) {
  const t = String(v).trim();
  const numericCol = typeof current === 'number' || /(_usd|_local|amount|_no_of|^year_|_year$|count)$/.test(column) || /^(year_found|amount_usd)$/.test(column);
  const n = t.replace(/[$,\s]/g, '');
  if (numericCol && /^-?\d+(\.\d+)?$/.test(n)) return Number(n);
  return t;
}
