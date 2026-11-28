// Applies editors' decisions typed into the Claims tab. Runs every 10 minutes from the Worker's cron.
// Port of Code.gs applyDecision. The editor's own name goes in Claims.reviewer: the Sheets API cannot see
// who typed a cell, so the reviewer column is the audit trail (blank becomes "editor").
import { toObjects, colLetter } from '../../shared/google.js';
import { isTrue, typedValue } from './rules.js';
import { getContact, markNotified, sendEmail } from './services.js';

const OPEN = ['proposed', 'held'];
const today = now => new Date(now).toISOString().slice(0, 10);
const nextId = (rows, key, prefix, width) => {
  let max = 0;
  for (const r of rows) { const m = String(r[key] ?? '').match(/(\d+)$/); if (m) max = Math.max(max, Number(m[1])); }
  return prefix + String(max + 1).padStart(width, '0');
};
const rowFrom = (head, obj) => head.map(h => obj[h] === undefined || obj[h] === null ? '' : obj[h]);

export async function applyDecisions(api, env, now = Date.now()) {
  const raw = await api.values(['Claims', 'Change_Log', 'Conflicts', 'Sources', 'Config']);
  const head = { Claims: raw.Claims[0].map(String), Change_Log: raw.Change_Log[0].map(String), Conflicts: raw.Conflicts[0].map(String), Sources: raw.Sources[0].map(String) };
  const claims = toObjects(raw.Claims), log = toObjects(raw.Change_Log), conflicts = toObjects(raw.Conflicts), sources = toObjects(raw.Sources);
  const cfg = Object.fromEntries(toObjects(raw.Config).map(r => [r.key, r.value]));
  const C = h => colLetter(head.Claims.indexOf(h));
  const result = { applied: [], blocked: [], sources_added: 0 };
  const iso = new Date(now).toISOString();
  const tables = {};
  const loadTab = async tab => tables[tab] ||= { raw: (await api.values([tab]))[tab] };
  // A row can move if someone sorts or inserts while we work. Re-read the id cell before every write.
  const still = async (tab, row, id) => String(((await api.values([`'${tab}'!A${row}:A${row}`]))[`'${tab}'!A${row}:A${row}`][0] || [])[0] ?? '') === String(id);

  for (const c of claims.filter(x => x.decision && OPEN.includes(x.status))) {
    const reviewer = String(c.reviewer || 'editor').trim();
    const writes = [];
    const set = (h, v) => writes.push({ range: `'Claims'!${C(h)}${c._row}`, values: [[v]] });
    const block = async msg => {
      result.blocked.push({ claim_id: c.claim_id, reason: msg });
      if (!String(c.auto_checks || '').includes(msg)) { set('auto_checks', [c.auto_checks, 'BLOCKED: ' + msg].filter(Boolean).join(' | ')); await flush(); }
    };
    const flush = async () => { if (writes.length && await still('Claims', c._row, c.claim_id)) await api.update(writes.splice(0)); };

    if (!['merge_verified', 'merge_reported', 'reject', 'dispute'].includes(c.decision)) { await block('Unknown decision. Use merge_verified, merge_reported, reject or dispute.'); continue; }
    if (c.decision === 'reject') {
      set('status', 'rejected'); set('reviewer', reviewer); set('reviewed_at', iso);
      if (!c.decision_reason) set('decision_reason', 'No reason recorded');
      if (c.visibility === 'held') set('visibility', 'public');
      await flush();
      result.applied.push({ claim_id: c.claim_id, decision: 'reject' });
      await tell(env, cfg, c, 'was not accepted', c.decision_reason || 'The source did not support the change.');
      continue;
    }
    if (c.decision === 'dispute') {
      const id = nextId(conflicts, 'conflict_id', 'X-', 4);
      await api.append('Conflicts', [rowFrom(head.Conflicts, { conflict_id: id, tab: c.tab, record_id: c.record_id, field: c.field, value_a: c.old_value, value_b: c.new_value, basis: `Claim ${c.claim_id}: sources disagree`, status: 'open' })]);
      conflicts.push({ conflict_id: id });
      set('status', 'disputed'); set('reviewer', reviewer); set('reviewed_at', iso);
      await flush();
      result.applied.push({ claim_id: c.claim_id, decision: 'dispute', conflict_id: id });
      continue;
    }
    // merge_verified or merge_reported
    if (c.kind === 'link_drop') { await block('A dropped link cannot be merged. Turn it into a claim on a field, then reject this row.'); continue; }
    if (c.interest_type === 'financial' && c.risk === 'high') {
      if (!c.second_reviewer || !c.reviewer) { await block('Needs two reviewers: put your name in reviewer and a second person in second_reviewer.'); continue; }
      if (String(c.second_reviewer).trim().toLowerCase() === reviewer.toLowerCase()) { await block('The second reviewer must be a different person.'); continue; }
    }
    if (c.decision === 'merge_verified' && !c.source_url) { await block('Cannot merge as verified without a source link. Use merge_reported.'); continue; }
    if (String(c.auto_checks).includes('SALE_WINDOW') && !String(c.auto_checks).includes('primary_source')) { await block('Sale window: only primary-sourced claims merge on this record right now.'); continue; }

    const T = await loadTab(c.tab);
    const th = (T.raw[0] || []).map(String), rows = toObjects(T.raw);
    const target = rows.find(r => String(r[th[0]]) === String(c.record_id));
    const fc = th.indexOf(c.field);
    if (!target || fc < 0) { await block('Target row or column not found.'); continue; }
    if (!await still(c.tab, target._row, c.record_id)) { result.blocked.push({ claim_id: c.claim_id, reason: 'Row moved; will retry.' }); delete tables[c.tab]; continue; }

    const conf = c.decision === 'merge_verified' ? 'verified' : 'reported';
    const oldNow = target[c.field] ?? '';
    const value = typedValue(c.new_value, oldNow === '' ? undefined : oldNow, c.field);
    const W = (h, v) => ({ range: `'${c.tab}'!${colLetter(th.indexOf(h))}${target._row}`, values: [[v]] });
    const tw = [W(c.field, value)];
    if (th.includes('last_checked')) tw.push(W('last_checked', today(now)));
    // The row's confidence only moves down to the weakest fact on it, never up on one field's say-so.
    if (th.includes('confidence') && conf === 'reported' && target.confidence === 'verified') tw.push(W('confidence', 'reported'));
    if (c.source_url && th.includes('source_1') && ![target.source_1, target.source_2, target.source_3].includes(c.source_url)) {
      const slot = !target.source_1 ? 'source_1' : !target.source_2 && th.includes('source_2') ? 'source_2' : !target.source_3 && th.includes('source_3') ? 'source_3' : null;
      if (slot) tw.push(W(slot, c.source_url));
    }
    await api.update(tw);
    for (const w of tw) { const h = th[colNum(w.range)]; target[h] = w.values[0][0]; }
    const changeId = nextId(log, 'change_id', 'CH-', 6);
    await api.append('Change_Log', [rowFrom(head.Change_Log, {
      change_id: changeId, timestamp: iso, tab: c.tab, record_id: c.record_id, field: c.field, old_value: oldNow, new_value: value,
      reason: c.kind === 'first_hand' ? 'First-hand account' : 'Correction from a contributor', claim_id: c.claim_id, source_url: c.source_url,
      proposed_by: c.contributor_display || 'Anonymous', merged_by: reviewer, confidence: conf,
    })]);
    log.push({ change_id: changeId });
    set('status', 'merged'); set('merged_confidence', conf); set('reviewer', reviewer); set('reviewed_at', iso); set('applied_at', iso);
    if (c.visibility === 'held') set('visibility', 'public');
    for (const o of claims) if (o._row !== c._row && o.tab === c.tab && String(o.record_id) === String(c.record_id) && o.field === c.field && OPEN.includes(o.status) && !o.decision) {
      writes.push({ range: `'Claims'!${C('status')}${o._row}`, values: [['superseded']] }); o.status = 'superseded';
    }
    await flush();
    result.applied.push({ claim_id: c.claim_id, decision: c.decision, change_id: changeId });
    await tell(env, cfg, c, 'was merged', 'The record now reads: ' + c.new_value);
  }

  // Any new link in a claim gets a row in Sources (Code.gs did this at intake; done here so ids never collide).
  const known = new Set(sources.map(s => s.url));
  const add = [];
  for (const c of claims) {
    const u = String(c.source_url || '').trim();
    if (!/^https?:\/\//.test(u) || known.has(u)) continue;
    known.add(u);
    const id = nextId([...sources, ...add.map(a => ({ source_id: a[0] }))], 'source_id', 'SRC-', 5);
    const domain = (u.match(/^https?:\/\/(?:www\.)?([^/]+)/) || [])[1] || '';
    const primary = /sothebys|christies|bonhams|phillips|ha\.com|drouot|joopiter|koller|\.gov|courtlistener|uscourts|doi\.org|museum|\.edu/i.test(domain);
    add.push(rowFrom(head.Sources, { source_id: id, url: u, domain, source_type: primary ? '' : 'press or other', primary: primary ? 'TRUE' : 'FALSE', first_used_in: 'Claims:' + c.claim_id, accessed: today(now) }));
  }
  if (add.length) { await api.append('Sources', add); result.sources_added = add.length; }
  return result;
}
const colNum = range => { const m = range.match(/!([A-Z]+)\d+$/); return [...m[1]].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1; };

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
