// Bone Census correction inbox (Cloudflare Worker).
//   POST /claim     a correction from the site's form -> one RAW row in the Sheet's Claims tab
//   GET  /health    liveness only
//   cron */10       apply editors' decisions, then start a site build if anything changed
//   cron 7 * * * *  hourly backstop build (GitHub pauses schedules in quiet public repos)
//   cron 0 8 * * *  daily digest to the editor
import { sheetsClient, SCOPE_WRITE, toObjects } from '../../shared/google.js';
import { normalise, validate, claimId, fail } from './rules.js';
import { turnstileOk, saveContact, sendEmail, dispatchBuild, purgeContacts } from './services.js';
import { applyDecisions, digest } from './decide.js';

const MAX_BODY = 8192;
const api = env => sheetsClient({ sa: JSON.parse(env.GOOGLE_SA_WRITE), scope: SCOPE_WRITE, spreadsheetId: env.SHEET_ID, base: env.SHEETS_BASE || undefined, tokenUrl: env.GOOGLE_TOKEN_URL || undefined });

function allowedOrigin(env, origin) {
  if (!origin) return null;
  let host; try { host = new URL(origin).hostname; } catch { return null; }
  const list = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  for (const o of list) {
    if (o === origin) return origin;
    if (o.startsWith('*.') && host.endsWith(o.slice(1)) && origin.startsWith('https://')) return origin;   // preview deployments
  }
  return null;
}
const json = (obj, status, origin) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...(origin ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {}) },
});
const sha = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');

async function handleClaim(req, env, ctx, origin) {
  const len = Number(req.headers.get('content-length') || 0);
  if (len > MAX_BODY) return fail('Too long.', 413);
  const text = await req.text();
  if (text.length > MAX_BODY) return fail('Too long.', 413);
  let body; try { body = JSON.parse(text); } catch { return fail('Bad request'); }
  if (!body || typeof body !== 'object') return fail('Bad request');
  const b = normalise(body);
  const ip = req.headers.get('cf-connecting-ip') || '';
  if (!env.TURNSTILE_SECRET) return fail('The inbox is not configured yet.', 503);
  if (!await turnstileOk(env, b.turnstile_token, ip)) return fail('Bot check failed. Reload the page and try again.', 403);

  const sheet = api(env);
  const base = await sheet.values(['Fields', 'Config', 'Claims', 'Sources', 'Calendar', 'Sales']);
  const fields = toObjects(base.Fields);
  const cfg = Object.fromEntries(toObjects(base.Config).map(r => [r.key, r.value]));
  // Rate limit per network per day, on a salted hash: the address itself is never stored.
  const day = new Date().toISOString().slice(0, 10);
  const rlKey = `rl:${day}:${(await sha((env.IP_SALT || '') + ip)).slice(0, 24)}`;
  const used = Number(await env.RL.get(rlKey) || 0);
  if (used >= (Number(cfg.anon_claims_per_day) || 3)) return fail('Daily limit reached. Thank you; come back tomorrow.', 429);

  const claimable = new Set(fields.filter(f => String(f.claimable).toUpperCase() === 'TRUE').map(f => f.tab));
  if (b.kind !== 'link_drop' && !claimable.has(b.tab)) return fail('That field cannot be corrected here.');
  const tabRows = b.kind === 'link_drop' ? [] : b.tab === 'Sales' ? base.Sales : (await sheet.values([b.tab]))[b.tab];
  const v = validate(b, {
    fields, table: toObjects(tabRows), claims: toObjects(base.Claims), sources: toObjects(base.Sources),
    sales: toObjects(base.Sales), calendar: toObjects(base.Calendar), cfg, now: Date.now(),
  });
  if (!v.ok) return v;

  const id = claimId(Date.now(), crypto.getRandomValues(new Uint8Array(4)));
  const head = base.Claims[0].map(String);
  const row = {
    claim_id: id, received_at: new Date().toISOString(), tab: b.kind === 'link_drop' ? '' : b.tab, record_id: b.record_id, field: b.kind === 'link_drop' ? '' : b.field,
    old_value: v.old, new_value: b.new_value, kind: b.kind, source_url: b.source_url, note: b.note,
    contributor_id: '', contributor_display: 'Anonymous', contributor_level: 'anonymous',
    interest_type: b.interest_type, interest_detail: b.interest_detail, risk: v.risk,
    visibility: v.held ? 'held' : 'public', auto_checks: v.checks.join(' | '), status: v.held ? 'held' : 'proposed',
  };
  await sheet.append('Claims', [head.map(h => row[h] ?? '')]);     // RAW: stored literally, never evaluated
  await env.RL.put(rlKey, String(used + 1), { expirationTtl: 172800 });
  let contact = true;
  if (b.email || b.display) contact = await saveContact(env, { claim_id: id, email: b.email || null, display_requested: b.display || null });
  ctx.waitUntil(sendEmail(env, {
    to: env.EDITOR_EMAIL || cfg.editor_email,
    subject: `${cfg.site_name || 'Bone Census'}: new claim ${id}${v.held ? ' (held)' : ''}`,
    text: `${b.tab || 'link'} ${b.record_id} ${b.field}\nRisk: ${v.risk}. Interest: ${b.interest_type}. Checks: ${v.checks.join(', ') || 'none'}.\n${b.email ? 'Contact email on file.\n' : ''}\nDecide in the Claims tab: https://docs.google.com/spreadsheets/d/${env.SHEET_ID}/edit`,
  }));
  return { ok: true, status: 200, claim_id: id, visibility: row.visibility, ...(contact ? {} : { note: 'Your correction was received, but we could not store your email. Check the Corrections page for the outcome.' }) };
}

export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    const origin = allowedOrigin(env, req.headers.get('origin'));
    if (req.method === 'OPTIONS') {
      if (!origin) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400', vary: 'Origin' } });
    }
    if (u.pathname === '/health') return json({ ok: true }, 200, origin);
    if (u.pathname === '/claim' && req.method === 'POST') {
      if (!origin) return json({ ok: false, error: 'Not allowed' }, 403, null);
      try {
        const r = await handleClaim(req, env, ctx, origin);
        const { status, ...out } = r;
        return json(out, status || (r.ok ? 200 : 400), origin);
      } catch (e) {
        console.error('claim failed:', e.message);
        return json({ ok: false, error: 'Could not send. Try again in a minute.' }, 502, origin);
      }
    }
    return json({ ok: false, error: 'Not found' }, 404, origin);
  },
  async scheduled(event, env, ctx) {
    const sheet = api(env);
    if (event.cron === '0 8 * * *') { const d = await digest(sheet, env); console.log('digest', JSON.stringify(d), 'purge', await purgeContacts(env)); return; }
    if (event.cron === '7 * * * *') { console.log('backstop build', await dispatchBuild(env, 'hourly backstop')); return; }
    const r = await applyDecisions(sheet, env);
    console.log('decisions', JSON.stringify({ applied: r.applied.length, blocked: r.blocked.length, sources_added: r.sources_added }));
    if (r.applied.length) console.log('build', await dispatchBuild(env, `${r.applied.length} decision(s)`));
  },
};
