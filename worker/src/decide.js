// Applies editors' decisions typed into Claims. The coordinator serializes whole runs;
// Sheets remains the source of truth. Fresh preflights bound races with human edits.
import { toObjects, colLetter } from '../../shared/google.js';
import { isTrue, typedValue, sourceIsPrimary, sourceHostname } from './rules.js';
import { getContact, markNotified, sendEmail } from './services.js';

const OPEN = ['proposed', 'held'];
const today = now => new Date(now).toISOString().slice(0, 10);
const nextId = (rows, key, prefix, width) => {
  let max = 0;
  for (const r of rows) { const m = String(r[key] ?? '').match(/(\d+)$/); if (m) max = Math.max(max, Number(m[1])); }
  return prefix + String(max + 1).padStart(width, '0');
};
const rowFrom = (head, obj) => head.map(h => obj[h] === undefined || obj[h] === null ? '' : obj[h]);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// Never use formulaValue, even when an editor has typed formula-looking text.
const cell = v => ({ userEnteredValue: typeof v === 'number' && Number.isFinite(v) ? { numberValue: v } :
  typeof v === 'boolean' ? { boolValue: v } : { stringValue: String(v ?? '') } });
const updateCell = (sheetId, row, col, value) => ({ updateCells: {
  start: { sheetId, rowIndex: row - 1, columnIndex: col },
  rows: [{ values: [cell(value)] }], fields: 'userEnteredValue',
} });
const appendCells = (sheetId, head, obj) => ({ appendCells: {
  sheetId, rows: [{ values: rowFrom(head, obj).map(cell) }], fields: 'userEnteredValue',
} });
const unique = (rows, key, id) => {
  const matches = rows.filter(r => String(r[key]) === String(id));
  return matches.length === 1 ? matches[0] : null;
};

export async function applyDecisions(api, env, now = Date.now()) {
  const raw = await api.values(['Claims', 'Config']);
  const cfg = Object.fromEntries(toObjects(raw.Config).map(r => [r.key, r.value]));
  const result = { applied: [], blocked: [], sources_added: 0 };
  const iso = new Date(now).toISOString();
  const metadata = await api.meta();
  const ids = new Map((metadata.sheets || []).map(s => [s.properties.title, s.properties.sheetId]));
  const sheetId = tab => {
    if (!Number.isInteger(ids.get(tab))) throw new Error('Missing sheet metadata for decision commit');
    return ids.get(tab);
  };
  const candidates = toObjects(raw.Claims).filter(c => c.decision && OPEN.includes(c.status));

  for (const candidate of candidates) {
    const fresh = await api.values(['Claims', 'Change_Log', 'Conflicts']);
    const claims = toObjects(fresh.Claims);
    const c = unique(claims, 'claim_id', candidate.claim_id);
    const blocked = reason => result.blocked.push({ claim_id: candidate.claim_id, reason });
    if (!c) { blocked('Claim missing or duplicate ID; will retry after repair.'); continue; }
    if (!OPEN.includes(c.status)) continue; // A previous run (including a lost response) already closed it.
    if (c._row !== candidate._row) { blocked('Claim row moved; will retry.'); continue; }
    if (!same(c, candidate) || !same(fresh.Claims[0], raw.Claims[0])) { blocked('Claim or editor decision changed; will retry.'); continue; }
    const ch = fresh.Claims[0].map(String);
    const column = h => {
      const col = ch.indexOf(h);
      if (col < 0) throw new Error('Missing Claims column for decision commit');
      return col;
    };
    const log = toObjects(fresh.Change_Log), conflicts = toObjects(fresh.Conflicts);
    const reviewer = String(c.reviewer || 'editor').trim();
    // Old versions wrote the log/conflict before closing Claims. Never silently replay
    // those partial states; an editor must reconcile them against the current target.
    const previous = log.find(r => String(r.claim_id) === String(c.claim_id));
    const previousConflict = conflicts.find(r => String(r.basis || '').startsWith(`Claim ${c.claim_id}:`));

    // Recheck complete rows, not only IDs: moved rows, changed decisions/reviewers,
    // changed target values, and newly decided superseded claims all invalidate a commit.
    // Sheets has no compare-and-swap with human edits; there is no safe claim of that guarantee.
    const preflight = async (target, targetHead, others = []) => {
      const tabs = ['Claims', ...(target ? [c.tab] : [])];
      const check = await api.values(tabs);
      const current = toObjects(check.Claims);
      if (!same(check.Claims[0], fresh.Claims[0]) || !same(unique(current, 'claim_id', c.claim_id), c) ||
          others.some(o => !same(unique(current, 'claim_id', o.claim_id), o))) {
        blocked('Claim row moved or editor decision changed; will retry.'); return false;
      }
      if (target && (!same(check[c.tab][0], targetHead) ||
          !same(unique(toObjects(check[c.tab]), String(targetHead[0]), c.record_id), target))) {
        blocked('Target row moved or changed; will retry.'); return false;
      }
      return true;
    };
    const block = async reason => {
      blocked(reason);
      if (!String(c.auto_checks || '').includes(reason)) {
        if (!await preflight()) return;
        await api.update([{ range: `'Claims'!${colLetter(column('auto_checks'))}${c._row}`,
          values: [[[c.auto_checks, 'BLOCKED: ' + reason].filter(Boolean).join(' | ')]] }]);
      }
    };
    const claimRequests = obj => Object.entries(obj).map(([h, v]) => updateCell(sheetId('Claims'), c._row, column(h), v));
    if (previous || previousConflict) {
      await block('Existing ' + (previous ? 'Change_Log' : 'Conflicts') + ' entry for this claim; manual recovery required. No decision repeated.');
      continue;
    }
    if (!['merge_verified', 'merge_reported', 'reject', 'dispute'].includes(c.decision)) { await block('Unknown decision. Use merge_verified, merge_reported, reject or dispute.'); continue; }
    if (c.decision === 'reject') {
      const fields = { status: 'rejected', reviewer, reviewed_at: iso };
      if (!c.decision_reason) fields.decision_reason = 'No reason recorded';
      if (c.visibility === 'held') fields.visibility = 'public';
      if (!await preflight()) continue;
      await api.update(Object.entries(fields).map(([h, v]) => ({ range: `'Claims'!${colLetter(column(h))}${c._row}`, values: [[v]] })));
      result.applied.push({ claim_id: c.claim_id, decision: 'reject' });
      await tell(env, cfg, c, 'was not accepted', c.decision_reason || 'The source did not support the change.');
      continue;
    }
    if (c.decision === 'dispute') {
      const id = nextId(conflicts, 'conflict_id', 'X-', 4);
      const requests = [appendCells(sheetId('Conflicts'), fresh.Conflicts[0].map(String), {
        conflict_id: id, tab: c.tab, record_id: c.record_id, field: c.field, value_a: c.old_value,
        value_b: c.new_value, basis: `Claim ${c.claim_id}: sources disagree`, status: 'open',
      }), ...claimRequests({ status: 'disputed', reviewer, reviewed_at: iso })];
      if (!await preflight()) continue;
      await api.batch(requests);
      result.applied.push({ claim_id: c.claim_id, decision: 'dispute', conflict_id: id });
      continue;
    }
    if (c.kind === 'link_drop') { await block('A dropped link cannot be merged. Turn it into a claim on a field, then reject this row.'); continue; }
    if (c.interest_type === 'financial' && c.risk === 'high') {
      if (!c.second_reviewer || !c.reviewer) { await block('Needs two reviewers: put your name in reviewer and a second person in second_reviewer.'); continue; }
      if (String(c.second_reviewer).trim().toLowerCase() === reviewer.toLowerCase()) { await block('The second reviewer must be a different person.'); continue; }
    }
    if (c.decision === 'merge_verified' && !c.source_url) { await block('Cannot merge as verified without a source link. Use merge_reported.'); continue; }
    if (String(c.auto_checks).includes('SALE_WINDOW') && !String(c.auto_checks).includes('primary_source')) { await block('Sale window: only primary-sourced claims merge on this record right now.'); continue; }

    // Never reuse a cached target: another claim in this run may have just changed it.
    const targetRaw = (await api.values([c.tab]))[c.tab];
    const th = (targetRaw[0] || []).map(String);
    const target = unique(toObjects(targetRaw), th[0], c.record_id);
    const fc = th.indexOf(c.field);
    if (!target || fc < 0) { await block('Target row or column not found, or duplicate record ID.'); continue; }
    const conf = c.decision === 'merge_verified' ? 'verified' : 'reported';
    const oldNow = target[c.field] ?? '';
    const value = typedValue(c.new_value, oldNow === '' ? undefined : oldNow, c.field);
    const targetFields = { [c.field]: value };
    if (th.includes('last_checked')) targetFields.last_checked = today(now);
    // Confidence only moves down to the weakest fact; one field cannot upgrade the row.
    if (th.includes('confidence') && conf === 'reported' && target.confidence === 'verified') targetFields.confidence = 'reported';
    if (c.source_url && th.includes('source_1') && ![target.source_1, target.source_2, target.source_3].includes(c.source_url)) {
      const slot = !target.source_1 ? 'source_1' : !target.source_2 && th.includes('source_2') ? 'source_2' : !target.source_3 && th.includes('source_3') ? 'source_3' : null;
      if (slot) targetFields[slot] = c.source_url;
    }
    const changeId = nextId(log, 'change_id', 'CH-', 6);
    const requests = Object.entries(targetFields).map(([h, v]) => updateCell(sheetId(c.tab), target._row, th.indexOf(h), v));
    requests.push(appendCells(sheetId('Change_Log'), fresh.Change_Log[0].map(String), {
      change_id: changeId, timestamp: iso, tab: c.tab, record_id: c.record_id, field: c.field, old_value: oldNow, new_value: value,
      reason: c.kind === 'first_hand' ? 'First-hand account' : 'Correction from a contributor', claim_id: c.claim_id, source_url: c.source_url,
      proposed_by: c.contributor_display || 'Anonymous', merged_by: reviewer, confidence: conf,
    }));
    const fields = { status: 'merged', merged_confidence: conf, reviewer, reviewed_at: iso, applied_at: iso };
    if (c.visibility === 'held') fields.visibility = 'public';
    requests.push(...claimRequests(fields));
    const others = claims.filter(o => o.claim_id !== c.claim_id && o.tab === c.tab && String(o.record_id) === String(c.record_id) && o.field === c.field && OPEN.includes(o.status) && !o.decision);
    for (const o of others) requests.push(updateCell(sheetId('Claims'), o._row, column('status'), 'superseded'));
    if (!await preflight(target, targetRaw[0], others)) continue;
    await api.batch(requests); // Target + log + all claim statuses succeed or fail together.
    result.applied.push({ claim_id: c.claim_id, decision: c.decision, change_id: changeId });
    await tell(env, cfg, c, 'was merged', 'The record now reads: ' + c.new_value);
  }

  // Harvest separately, using a fresh exact-URL set. Never change curated Sources flags.
  const harvest = await api.values(['Claims', 'Sources']);
  const sources = toObjects(harvest.Sources), known = new Set(sources.map(s => s.url));
  const add = [], addedIds = [];
  for (const c of toObjects(harvest.Claims)) {
    const u = String(c.source_url || '').trim();
    const domain = sourceHostname(u);
    if (!domain || known.has(u)) continue;
    known.add(u);
    const id = nextId([...sources, ...addedIds], 'source_id', 'SRC-', 5);
    const primary = sourceIsPrimary(u, sources);
    addedIds.push({ source_id: id });
    add.push(rowFrom(harvest.Sources[0].map(String), { source_id: id, url: u, domain, source_type: primary ? '' : 'press or other', primary: primary ? 'TRUE' : 'FALSE', first_used_in: 'Claims:' + c.claim_id, accessed: today(now) }));
  }
  if (add.length) { await api.append('Sources', add); result.sources_added = add.length; }
  return result;
}

// Tell the contributor what happened, if they left an email. Off until the sending domain is verified.
async function tell(env, cfg, c, verb, detail) {
  if (String(env.NOTIFY_CONTRIBUTORS) !== 'true') return;
  const contact = await getContact(env, c.claim_id);
  if (!contact || !contact.email || contact.notified_at) return;
  const site = cfg.site_name || 'Bone Census', base = env.SITE_BASE_URL || cfg.site_base_url || '';
  const ok = await sendEmail(env, {
    to: contact.email, subject: `${site}: your correction ${verb}`,
    text: `Your proposed change to "${c.field}" on ${c.record_id} ${verb}.\n\n${detail}\n\nEvery change is listed at ${base}/corrections/\n\nTo delete your details, reply to this message.`,
  });
  if (ok) await markNotified(env, c.claim_id);
}

// Daily: high-severity checks and claims waiting longer than the review target. Silence means all is well.
export async function digest(api, env, now = Date.now()) {
  const raw = await api.values(['Checks', 'Claims', 'Config']);
  const cfg = Object.fromEntries(toObjects(raw.Config).map(r => [r.key, r.value]));
  const to = env.EDITOR_EMAIL || cfg.editor_email;
  const high = toObjects(raw.Checks).filter(r => r.severity === 'high' && Number(r.count) > 0);
  const sla = Number(cfg.review_sla_hours || 72) * 3600000;
  const late = toObjects(raw.Claims).filter(r => !r.decision && OPEN.includes(r.status) && now - Date.parse(r.received_at) > sla);
  if (!high.length && !late.length) return { sent: false, high: 0, late: 0 };
  let text = late.length ? `${late.length} claim(s) have waited longer than ${cfg.review_sla_hours || 72} hours: ${late.map(r => r.claim_id).join(', ')}\n\n` : '';
  text += high.map(r => `${r.count}  ${r.check}`).join('\n');
  text += `\n\nhttps://docs.google.com/spreadsheets/d/${env.SHEET_ID}/edit`;
  const sent = await sendEmail(env, { to, subject: `${cfg.site_name || 'Bone Census'}: ${late.length + high.length} thing(s) need attention`, text });
  return { sent, high: high.length, late: late.length };
}
export { isTrue };
