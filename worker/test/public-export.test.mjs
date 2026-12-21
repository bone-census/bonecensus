import assert from 'node:assert/strict';
import test from 'node:test';
import { publicExport } from '../../shared/publish.js';
import { append, correction, fixture, link, mixedFixture, rejectedLinks, rejectedTargets } from './public-export.fixture.mjs';

const addHistory = (grid, data) => { append(grid, 'Change_Log', data); append(grid, 'Claims', data); };
const denied = grid => {
  const x = publicExport(grid);
  assert.deepEqual(x.tabs.Changes, []);
  assert.deepEqual(x.tabs.Claims, []);
};

test('field history fails closed for unpublished, unknown, private and legacy targets', async t => {
  for (const [name, extra] of rejectedTargets) await t.test(name, () => {
    const grid = fixture();
    addHistory(grid, correction('DENIED', { ...extra, old_value: 'PRIVATE-OLD', new_value: 'PRIVATE-NEW',
      proposed_by: 'PRIVATE-ATTRIBUTION', contributor_display: 'PRIVATE-ATTRIBUTION' }));
    denied(grid);
  });
});

test('duplicate target IDs fail closed even when only one row is published', async t => {
  for (const publish of [true, false]) await t.test(`duplicate publish=${publish}`, () => {
    const grid = fixture();
    append(grid, 'Sales', { sale_id: 'S-TEST', publish, city: 'PRIVATE-DUPLICATE' });
    addHistory(grid, correction('DUPLICATE'));
    denied(grid);
    // Do not change feed-row counts or pick one row to resolve the duplicate.
    assert.equal(publicExport(grid).counts.Sales, publish ? 2 : 1);
  });
});

test('history disappears after a target is unpublished or its field becomes private', async t => {
  for (const edit of ['unpublish', 'private field', 'remove feed', 'remove tab', 'remove Fields', 'empty ID header']) {
    await t.test(edit, () => {
      const grid = fixture(); addHistory(grid, correction('ONCE-PUBLIC'));
      assert.equal(publicExport(grid).tabs.Changes.length, 1);
      if (edit === 'unpublish') grid.Sales[1][1] = false;
      if (edit === 'private field') grid.Fields.find(r => r[0] === 'Sales' && r[1] === 'city')[2] = false;
      if (edit === 'remove feed') grid.Config[1][1] = 'Wanted';
      if (edit === 'remove tab') delete grid.Sales;
      if (edit === 'remove Fields') delete grid.Fields;
      if (edit === 'empty ID header') grid.Sales[0][0] = null;
      denied(grid);
    });
  }
});

test('gate uses first target header and public target metadata, not claimability or Change_Log metadata', () => {
  const grid = fixture();
  grid.Sales[0][0] = 'stable_key';
  append(grid, 'Fields', { tab: 'Sales', column: 'stable_key', public: true, claimable: false });
  addHistory(grid, correction('PUBLIC-ID-CORRECTION', { field: 'stable_key' }));
  assert.equal(publicExport(grid).tabs.Changes.length, 1);
  assert.equal(publicExport(grid).tabs.Claims.length, 1);
  assert.ok(!grid.Fields.some(r => r[0] === 'Change_Log'));
});

test('valid corrections retain order, shape, zero/false values and anonymous attribution; privacy columns stay omitted', () => {
  const x = publicExport(mixedFixture());
  assert.deepEqual(x.tabs.Changes.map(r => r.change_id), ['OK-disputed', 'OK-rejected', 'OK-merged', 'OK-proposed']);
  assert.deepEqual(x.tabs.Claims.map(r => r.claim_id), ['OK-proposed', 'OK-merged', 'OK-rejected', 'OK-disputed', 'LINK-OK']);
  assert.deepEqual(Object.keys(x.tabs.Changes[0]), ['change_id', 'timestamp', 'tab', 'record_id', 'field', 'old_value', 'new_value', 'reason', 'source_url', 'proposed_by', 'confidence']);
  assert.deepEqual(Object.keys(x.tabs.Claims[0]), ['claim_id', 'received_at', 'tab', 'record_id', 'field', 'old_value', 'new_value', 'kind', 'source_url', 'by', 'interest_type', 'status', 'merged_confidence', 'decision_reason', 'reviewed_at']);
  for (const r of [...x.tabs.Changes, ...x.tabs.Claims.filter(r => r.kind !== 'link_drop')]) {
    assert.equal(r.old_value, 0); assert.equal(r.new_value, false);
  }
  for (const r of x.tabs.Claims) {
    assert.equal(r.by, 'Anonymous'); assert.equal(r.received_at, '2026-12-01'); assert.equal(r.reviewed_at, '2026-12-02');
  }
  assert.doesNotMatch(JSON.stringify({ Changes: x.tabs.Changes, Claims: x.tabs.Claims }), /PRIVATE-|private@example/);
  assert.equal(x.tabs.Sales[0].price_premium_usd, 0);
  assert.ok(!('notes' in x.tabs.Sales[0]));
});

test('only public visibility and allowed statuses export field claims', async t => {
  for (const extra of [{ visibility: 'held' }, { visibility: 'private' }, { visibility: 'PUBLIC' },
    { status: 'held' }, { status: 'superseded' }, { status: null }]) await t.test(JSON.stringify(extra), () => {
      const grid = fixture(); append(grid, 'Claims', correction('PRIVATE-CLAIM', extra)); denied(grid);
    });
});

test('reviewed standalone link drops remain compatible with null or blank target cells', async t => {
  for (const status of ['proposed', 'merged', 'rejected', 'disputed']) {
    for (const value of [null, '']) await t.test(`${status}, target cells ${JSON.stringify(value)}`, () => {
      const grid = fixture();
      append(grid, 'Claims', link('LINK', { status, tab: value, record_id: value, field: value, old_value: value }));
      const claims = publicExport(grid).tabs.Claims;
      assert.equal(claims.length, 1); assert.equal(claims[0].source_url, 'https://example.test/correction');
      assert.equal(claims[0].tab, value); assert.equal(claims[0].record_id, value);
      assert.equal(claims[0].field, value); assert.equal(claims[0].old_value, value);
    });
  }
});

test('link-drop exception rejects unreviewed, nonpublic and target-contaminated rows', async t => {
  for (const [name, extra] of rejectedLinks) await t.test(name, () => {
    const grid = fixture(); append(grid, 'Claims', link('PRIVATE-LINK', extra)); denied(grid);
  });
  await t.test('link-drop kind cannot bypass the gate even for a valid field target', () => {
    const grid = fixture(); append(grid, 'Claims', correction('NOT-A-STANDALONE-LINK', { kind: 'link_drop' })); denied(grid);
  });
});

test('Wanted, feed counts, Config, Dashboard and Checks behavior stays unchanged', () => {
  const grid = fixture(); addHistory(grid, correction('GOOD'));
  const x = publicExport(grid);
  assert.equal(x.counts.Sales, 1); assert.equal(x.counts.Wanted, 1);
  assert.deepEqual(x.tabs.Wanted, [{ wanted_id: 'W-TEST', kind: 'source', tab: 'Sales', record_id: 'S-HIDDEN',
    question: 'Existing Wanted semantics', opened: '2026-12-01' }]);
  assert.equal(x.config.site_name, 'Synthetic census'); assert.equal(x.dashboard['Sales rows'], 1);
  assert.equal(x.dashboard['Total of sold auction lots in scope, US$'], 0);
  assert.deepEqual(x.checks, [{ check: 'Synthetic high-severity check', severity: 'high', count: 0 }]);
  assert.ok(!('Changes' in x.counts)); assert.ok(!('Claims' in x.counts));
  grid.Dashboard[0] = ['metric', 'all rows'];
  assert.ok(Object.values(publicExport(grid).dashboard).every(v => v === null));
});
