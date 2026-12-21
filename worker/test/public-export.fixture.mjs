// Synthetic data only. No private workbook, credentials, or external services.
export const HEADERS = {
  Config: ['key', 'value'],
  Fields: ['tab', 'column', 'public', 'claimable'],
  Sales: ['sale_id', 'publish', 'city', 'price_premium_usd', 'in_scope', 'channel', 'outcome', 'date', 'source_1', 'notes'],
  Specimens: ['specimen_id', 'publish', 'name', 'source_1'],
  Custody: ['custody_id', 'publish', 'source_1'],
  Entities: ['entity_id', 'publish', 'source_1'],
  Relationships: ['relationship_id', 'publish', 'source_1'],
  Grants: ['grant_id', 'publish', 'source_1'],
  Calendar: ['calendar_id', 'publish', 'source_1'],
  Wanted: ['wanted_id', 'kind', 'tab', 'record_id', 'question', 'opened', 'status'],
  Change_Log: ['change_id', 'timestamp', 'tab', 'record_id', 'field', 'old_value', 'new_value', 'reason', 'source_url', 'proposed_by', 'confidence', 'claim_id', 'merged_by', 'email'],
  Claims: ['claim_id', 'received_at', 'tab', 'record_id', 'field', 'old_value', 'new_value', 'kind', 'source_url', 'contributor_display', 'interest_type', 'status', 'visibility', 'merged_confidence', 'decision_reason', 'reviewed_at', 'contributor_id', 'email', 'note', 'interest_detail', 'reviewer', 'second_reviewer', 'auto_checks'],
  Dashboard: ['metric', 'all rows', 'published rows'],
  Checks: ['check', 'severity', 'count'],
};
export const feedTabs = ['Sales', 'Specimens', 'Custody', 'Entities', 'Relationships', 'Grants', 'Calendar', 'Wanted'];
export const row = (tab, data) => HEADERS[tab].map(k => data[k] ?? null);
export const append = (grid, tab, data) => grid[tab].push(row(tab, data));
export const correction = (id, extra = {}) => ({
  change_id: id, claim_id: id, timestamp: '2026-12-01', received_at: '2026-12-01T12:00:00Z',
  tab: 'Sales', record_id: 'S-TEST', field: 'city', old_value: 'Old city', new_value: 'New city',
  reason: 'Source correction', source_url: 'https://example.test/correction', proposed_by: 'Anonymous',
  confidence: 'verified', kind: 'sourced', contributor_display: null, interest_type: 'none',
  status: 'merged', visibility: 'public', merged_confidence: 'verified',
  decision_reason: 'Reviewed source', reviewed_at: '2026-12-02T12:00:00Z',
  contributor_id: 'PRIVATE-CONTACT', email: 'private@example.invalid', note: 'PRIVATE-NOTE',
  interest_detail: 'PRIVATE-INTEREST', reviewer: 'PRIVATE-REVIEWER', second_reviewer: 'PRIVATE-SECOND',
  auto_checks: 'PRIVATE-CHECKS', merged_by: 'PRIVATE-MERGER', ...extra,
});
export function fixture() {
  const grid = Object.fromEntries(Object.entries(HEADERS).map(([tab, header]) => [tab, [[...header]]]));
  append(grid, 'Config', { key: 'feed_tabs', value: ' ' + feedTabs.join(', ') + ', ' });
  append(grid, 'Config', { key: 'site_name', value: 'Synthetic census' });
  // Public metadata deliberately has NO Change_Log columns. It describes targets.
  for (const tab of feedTabs.filter(t => t !== 'Wanted')) {
    for (const column of HEADERS[tab].filter(k => !['publish', 'notes'].includes(k))) {
      append(grid, 'Fields', { tab, column, public: true, claimable: column !== 'sale_id' });
    }
  }
  append(grid, 'Fields', { tab: 'Sales', column: 'notes', public: false, claimable: true });
  // Metadata alone does not create a target field that is absent from the header.
  append(grid, 'Fields', { tab: 'Sales', column: 'missing_column', public: true, claimable: true });
  append(grid, 'Sales', { sale_id: 'S-TEST', publish: true, city: 'New city', price_premium_usd: 0,
    in_scope: 'TRUE', channel: 'auction', outcome: 'Sold', date: '2020-01-01',
    source_1: 'https://example.test/sale', notes: 'PRIVATE-SALE-NOTES' });
  append(grid, 'Sales', { sale_id: 'S-HIDDEN', publish: false, city: 'PRIVATE-CITY', notes: 'PRIVATE-HIDDEN' });
  append(grid, 'Wanted', { wanted_id: 'W-TEST', kind: 'source', tab: 'Sales', record_id: 'S-HIDDEN',
    question: 'Existing Wanted semantics', opened: '2026-12-01', status: 'open' });
  append(grid, 'Wanted', { wanted_id: 'W-CLOSED', status: 'closed' });
  const metrics = {
    'Sales rows': 1, 'of which public auction lots in scope': 1, sold: 1, 'result unknown': 0,
    'Auction lots in scope that did not sell': 0, 'Total of sold auction lots in scope, US$': 0,
    Specimens: 0, 'Custody events': 0, 'People and organisations': 0, Relationships: 0,
    Grants: 0, 'total awarded, US$': 0, 'Open questions (Wanted)': 1, 'Laws, cases and regulators': 0,
  };
  for (const [metric, value] of Object.entries(metrics)) {
    grid.Dashboard.push([metric, value + 10, value]);
  }
  append(grid, 'Checks', { check: 'Synthetic high-severity check', severity: 'high', count: 0 });
  return grid;
}
export const rejectedTargets = [
  ['unpublished target', { record_id: 'S-HIDDEN' }],
  ['unknown record', { record_id: 'S-MISSING' }],
  ['unknown tab', { tab: 'Missing' }],
  ['private field', { field: 'notes' }],
  ['unknown field', { field: 'unknown_column' }],
  ['metadata without actual field', { field: 'missing_column' }],
  ['missing record', { record_id: null }],
  ['missing tab', { tab: null }],
  ['missing field', { field: null }],
  ['legacy global summary', { tab: '(all)', record_id: '(all)', field: '(all)' }],
  ['prototype-like unknown tab', { tab: '__proto__' }],
];
export const rejectedLinks = [
  ['unreviewed', { reviewed_at: null }],
  ['held', { visibility: 'held' }],
  ['private', { visibility: 'private' }],
  ['nonpublic status', { status: 'held' }],
  ['unpublished tab target', { tab: 'Sales', record_id: 'S-HIDDEN' }],
  ['public tab target', { tab: 'Sales' }],
  ['field target', { field: 'city' }],
  ['old fact', { old_value: 'PRIVATE-OLD' }],
  ['zero old fact', { old_value: 0 }],
  ['false old fact', { old_value: false }],
  ['unvalidated record target', { record_id: 'S-HIDDEN' }],
];
export const link = (id, extra = {}) => correction(id, { kind: 'link_drop', tab: null,
  record_id: null, field: null, old_value: null, new_value: null, status: 'rejected', ...extra });
export function mixedFixture() {
  const grid = fixture();
  for (const [i, [, extra]] of rejectedTargets.entries()) {
    const data = correction('DENIED-' + i, { ...extra, old_value: 'PRIVATE-OLD', new_value: 'PRIVATE-NEW',
      proposed_by: 'PRIVATE-ATTRIBUTION', contributor_display: 'PRIVATE-ATTRIBUTION' });
    append(grid, 'Change_Log', data); append(grid, 'Claims', data);
  }
  for (const status of ['proposed', 'merged', 'rejected', 'disputed']) {
    const data = correction('OK-' + status, { status, old_value: 0, new_value: false });
    append(grid, 'Change_Log', data); append(grid, 'Claims', data);
  }
  append(grid, 'Claims', link('LINK-OK'));
  for (const [i, [, extra]] of rejectedLinks.entries()) append(grid, 'Claims', link('LINK-DENIED-' + i, extra));
  return grid;
}
