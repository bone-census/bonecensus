// What may leave the Sheet. Mirrors site/tools/export_snapshot.py and the feed rules in Code.gs:
// only rows with publish = TRUE, only columns marked public in the Fields tab.
import { toObjects } from './google.js';

export const isTrue = v => String(v).toUpperCase() === 'TRUE';
const empty = v => v === null || v === undefined || v === '';
const iso10 = v => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) ? v.slice(0, 10) : v);

// grid: { tabName: rows[][] } as returned by sheetsClient.grid()
export function publicExport(grid) {
  const T = name => toObjects(grid[name] || []);
  const fields = T('Fields');
  const publicCols = {};
  for (const f of fields) if (isTrue(f.public)) (publicCols[f.tab] ||= []).push(f.column);
  const cfg = Object.fromEntries(T('Config').map(r => [r.key, r.value]));
  const tabs = {}, counts = {};
  for (const tab of String(cfg.feed_tabs || '').split(',').map(s => s.trim()).filter(Boolean)) {
    let rows;
    if (tab === 'Wanted') {
      rows = T(tab).filter(r => r.status === 'open').map(r => pick(r, ['wanted_id', 'kind', 'tab', 'record_id', 'question', 'opened'], true));
    } else {
      const cols = publicCols[tab] || [];
      rows = T(tab).filter(r => isTrue(r.publish)).map(r => { const o = {}; for (const k of cols) if (!empty(r[k])) o[k] = r[k]; return o; });
    }
    tabs[tab] = rows; counts[tab] = rows.length;
  }
  tabs.Changes = T('Change_Log').map(r => pick(r, ['change_id', 'timestamp', 'tab', 'record_id', 'field', 'old_value', 'new_value', 'reason', 'source_url', 'proposed_by', 'confidence'], true)).reverse();
  tabs.Claims = T('Claims')
    .filter(r => r.visibility === 'public' && ['proposed', 'merged', 'rejected', 'disputed'].includes(r.status))
    .map(r => ({
      claim_id: r.claim_id, received_at: iso10(r.received_at), tab: r.tab, record_id: r.record_id, field: r.field,
      old_value: r.old_value, new_value: r.new_value, kind: r.kind, source_url: r.source_url,
      by: r.contributor_display || 'Anonymous', interest_type: r.interest_type, status: r.status,
      merged_confidence: r.merged_confidence, decision_reason: r.decision_reason, reviewed_at: iso10(r.reviewed_at),
    }));
  // Dashboard: metric label -> value in the "published" column (falls back to null if the column is absent)
  const dash = grid.Dashboard || [];
  const pubCol = (dash[0] || []).findIndex(h => /^published/i.test(String(h ?? '')));
  const dashboard = {};
  for (const r of dash.slice(1)) if (!empty(r[0])) dashboard[String(r[0]).trim()] = pubCol >= 0 ? (r[pubCol] ?? null) : null;
  const checks = T('Checks').map(r => ({ check: r.check, severity: r.severity, count: Number(r.count) || 0 }));
  return { tabs, counts, dashboard, checks, config: cfg };
}

function pick(r, keys, keepNull) {
  const o = {};
  for (const k of keys) { const v = r[k] === undefined ? null : r[k]; if (keepNull || !empty(v)) o[k] = v; }
  return o;
}
