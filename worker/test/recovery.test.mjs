// Offline recovery regression tests; all Sheets traffic goes to a tiny in-memory mock.
// Run: node --test worker/test/recovery.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sheetsClient, SCOPE_WRITE, toObjects } from '../../shared/google.js';
import { applyDecisions } from '../src/decide.js';
import worker, { DecisionCoordinator } from '../src/index.js';
import { startMock } from './mock-google.mjs';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const sa = { client_email: 'offline@example.invalid', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
const headers = {
  Claims: ['claim_id', 'received_at', 'tab', 'record_id', 'field', 'old_value', 'new_value', 'kind', 'source_url', 'note', 'contributor_id', 'contributor_display', 'interest_type', 'risk', 'visibility', 'auto_checks', 'status', 'decision', 'merged_confidence', 'reviewer', 'second_reviewer', 'decision_reason', 'reviewed_at', 'applied_at'],
  Change_Log: ['change_id', 'timestamp', 'tab', 'record_id', 'field', 'old_value', 'new_value', 'reason', 'claim_id', 'source_url', 'proposed_by', 'merged_by', 'confidence'],
  Conflicts: ['conflict_id', 'tab', 'record_id', 'field', 'value_a', 'value_b', 'basis', 'status'],
  Sources: ['source_id', 'url', 'domain', 'source_type', 'primary', 'first_used_in', 'accessed'],
  Config: ['key', 'value'],
  Targets: ['record_id', 'amount_usd', 'confidence', 'last_checked', 'source_1', 'source_2', 'source_3'],
};
const row = (tab, obj) => headers[tab].map(h => obj[h] ?? '');
const claim = (id, fields = {}) => ({ claim_id: id, tab: 'Targets', record_id: 'T-1', field: 'amount_usd',
  old_value: 10, new_value: '20', kind: 'sourced', interest_type: 'none', risk: 'medium', visibility: 'public',
  status: 'proposed', decision: 'merge_reported', ...fields });
async function setup(t, claims = [claim('C-1')], extra = {}) {
  const tabs = Object.fromEntries(Object.entries(headers).map(([tab, h]) => [tab, [h]]));
  tabs.Claims.push(...claims.map(c => row('Claims', c)));
  tabs.Targets.push(row('Targets', { record_id: 'T-1', amount_usd: 10, confidence: 'verified' }),
    row('Targets', { record_id: 'T-2', amount_usd: 99, confidence: 'verified' }));
  for (const [tab, data] of Object.entries(extra)) tabs[tab].push(...data.map(r => row(tab, r)));
  const mock = await startMock({ state: { order: Object.keys(headers), tabs } });
  t.after(() => mock.close());
  const env = { SHEET_ID: 'offline-sheet', GOOGLE_SA_WRITE: JSON.stringify(sa), SHEETS_BASE: mock.url,
    GOOGLE_TOKEN_URL: mock.url + '/token', NOTIFY_CONTRIBUTORS: 'false' };
  const api = sheetsClient({ sa, scope: SCOPE_WRITE, spreadsheetId: env.SHEET_ID, base: mock.url, tokenUrl: env.GOOGLE_TOKEN_URL });
  const objects = tab => toObjects(mock.state.tabs[tab]);
  const edit = (tab, idKey, id, fields) => {
    const obj = objects(tab).find(r => r[idKey] === id);
    for (const [key, value] of Object.entries(fields)) mock.state.tabs[tab][obj._row - 1][headers[tab].indexOf(key)] = value;
  };
  const batches = [], batch = api.batch;
  api.batch = requests => { batches.push(structuredClone(requests)); return batch(requests); };
  return { mock, env, api, objects, edit, batches };
}
function coordinatorNamespace(env) {
  const coordinator = new DecisionCoordinator({}, env);
  env.DECISIONS = {
    idFromName: name => { assert.equal(name, 'master-sheet'); return name; },
    get: id => { assert.equal(id, 'master-sheet'); return { fetch: (url, init) => coordinator.fetch(new Request(url, init)) }; },
  };
  return coordinator;
}
function interceptValues(api, hook) {
  const values = api.values;
  let count = 0;
  api.values = async tabs => { await hook(tabs, ++count); return values(tabs); };
}

test('merge precommit failure leaves target, log, current and superseded claims unchanged', async t => {
  const f = await setup(t, [claim('C-1'), claim('C-old', { decision: '' })]);
  const before = structuredClone(f.mock.state);
  f.mock.faults.precommit = 1;
  await assert.rejects(applyDecisions(f.api, f.env, NOW), /HTTP 503/);
  assert.deepEqual(f.mock.state, before);
  assert.equal(f.mock.log.sheetsWrites.length, 0);
  assert.equal(f.batches.length, 1);
  const requests = f.batches[0];
  const names = new Set(requests.map(r => f.mock.state.order[(r.updateCells?.start || r.appendCells).sheetId]));
  assert.deepEqual([...names].sort(), ['Change_Log', 'Claims', 'Targets']);
  const result = await applyDecisions(f.api, f.env, NOW);
  assert.equal(result.applied.length, 1);
  assert.equal(f.objects('Claims')[1].status, 'superseded');
});

test('committed response loss retries without a second log or decision', async t => {
  const f = await setup(t);
  f.mock.faults.responseLoss = 1;
  await assert.rejects(applyDecisions(f.api, f.env, NOW));
  assert.equal(f.objects('Targets')[0].amount_usd, 20);
  assert.equal(f.objects('Claims')[0].status, 'merged');
  assert.equal(f.objects('Change_Log').length, 1);
  const retry = await applyDecisions(f.api, f.env, NOW);
  assert.deepEqual(retry.applied, []);
  assert.equal(f.objects('Change_Log').length, 1);
  assert.equal(f.batches.length, 1);
});

test('a moved Claims row is not reported applied or written at its old location', async t => {
  const f = await setup(t, [claim('C-1', { decision: 'reject' }), claim('C-other', { decision: '' })]);
  interceptValues(f.api, (tabs, n) => {
    if (n === 3) [f.mock.state.tabs.Claims[1], f.mock.state.tabs.Claims[2]] = [f.mock.state.tabs.Claims[2], f.mock.state.tabs.Claims[1]];
  });
  const result = await applyDecisions(f.api, f.env, NOW);
  assert.equal(result.applied.length, 0);
  assert.match(result.blocked[0].reason, /moved/);
  assert.ok(f.objects('Claims').every(c => c.status === 'proposed'));
  assert.equal(f.mock.log.sheetsWrites.length, 0);
});

test('a moved target row invalidates the whole merge, not only the target update', async t => {
  const f = await setup(t);
  interceptValues(f.api, tabs => {
    if (tabs.includes('Claims') && tabs.includes('Targets'))
      [f.mock.state.tabs.Targets[1], f.mock.state.tabs.Targets[2]] = [f.mock.state.tabs.Targets[2], f.mock.state.tabs.Targets[1]];
  });
  const result = await applyDecisions(f.api, f.env, NOW);
  assert.equal(result.applied.length, 0);
  assert.match(result.blocked[0].reason, /Target row moved/);
  assert.equal(f.objects('Targets').find(r => r.record_id === 'T-1').amount_usd, 10);
  assert.equal(f.objects('Change_Log').length, 0);
  assert.equal(f.objects('Claims')[0].status, 'proposed');
});

for (const [name, fields] of [['decision', { decision: 'reject' }], ['reviewer', { reviewer: 'Different editor' }], ['status', { status: 'rejected' }]]) {
  test(`fresh Claims read respects an edited ${name}`, async t => {
    const f = await setup(t);
    interceptValues(f.api, (tabs, n) => { if (n === 2) f.edit('Claims', 'claim_id', 'C-1', fields); });
    const result = await applyDecisions(f.api, f.env, NOW);
    assert.equal(result.applied.length, 0);
    assert.equal(f.objects('Targets')[0].amount_usd, 10);
    assert.equal(f.objects('Change_Log').length, 0);
    if (name !== 'status') assert.match(result.blocked[0].reason, /changed/);
  });
}

test('two decided claims on one target each log the freshly committed old value', async t => {
  const f = await setup(t, [claim('C-1'), claim('C-2', { new_value: '30', reviewer: 'J. Editor' })]);
  const result = await applyDecisions(f.api, f.env, NOW);
  assert.equal(result.applied.length, 2);
  assert.deepEqual(f.objects('Change_Log').map(r => [r.old_value, r.new_value]), [[10, 20], [20, 30]]);
  assert.deepEqual(f.objects('Claims').map(c => c.reviewer), ['editor', 'J. Editor']);
  assert.equal(f.objects('Targets')[0].amount_usd, 30);
  assert.equal(f.objects('Targets')[0].confidence, 'reported');
});

test('a moved or newly decided superseded claim blocks rather than overwriting its editor', async t => {
  const f = await setup(t, [claim('C-1'), claim('C-old', { decision: '' })]);
  interceptValues(f.api, tabs => {
    if (tabs.includes('Claims') && tabs.includes('Targets')) f.edit('Claims', 'claim_id', 'C-old', { decision: 'reject' });
  });
  const result = await applyDecisions(f.api, f.env, NOW);
  assert.equal(result.applied.length, 0);
  assert.equal(f.objects('Claims')[1].status, 'proposed');
  assert.equal(f.objects('Claims')[1].decision, 'reject');
  assert.equal(f.objects('Change_Log').length, 0);
});

test('dispute append and claim status are atomic and response-loss retry is idempotent', async t => {
  const f = await setup(t, [claim('C-1', { decision: 'dispute' })]);
  const before = structuredClone(f.mock.state);
  f.mock.faults.precommit = 1;
  await assert.rejects(applyDecisions(f.api, f.env, NOW));
  assert.deepEqual(f.mock.state, before);
  f.mock.faults.responseLoss = 1;
  await assert.rejects(applyDecisions(f.api, f.env, NOW));
  assert.equal(f.objects('Claims')[0].status, 'disputed');
  assert.equal(f.objects('Conflicts').length, 1);
  const retry = await applyDecisions(f.api, f.env, NOW);
  assert.equal(retry.applied.length, 0);
  assert.equal(f.objects('Conflicts').length, 1);
});

for (const tab of ['Change_Log', 'Conflicts']) {
  test(`legacy partial ${tab} state blocks with a recovery reason instead of duplicating`, async t => {
    const entry = tab === 'Change_Log' ? { change_id: 'CH-000001', claim_id: 'C-1', new_value: 20 } :
      { conflict_id: 'X-0001', basis: 'Claim C-1: sources disagree' };
    const f = await setup(t, [claim('C-1', { decision: tab === 'Conflicts' ? 'dispute' : 'merge_reported' })], { [tab]: [entry] });
    for (let i = 0; i < 2; i++) {
      const result = await applyDecisions(f.api, f.env, NOW);
      assert.equal(result.applied.length, 0);
      assert.match(result.blocked[0].reason, /manual recovery required/);
    }
    assert.equal(f.objects(tab).length, 1);
    assert.equal(f.objects('Targets')[0].amount_usd, 10);
    assert.equal((f.objects('Claims')[0].auto_checks.match(/BLOCKED/g) || []).length, 1);
  });
}

test('failed rejection is not reported applied and retry closes it only after successful flush', async t => {
  const f = await setup(t, [claim('C-1', { decision: 'reject', visibility: 'held' })]);
  f.mock.faults.valuesUpdate = 1;
  await assert.rejects(applyDecisions(f.api, f.env, NOW));
  assert.equal(f.objects('Claims')[0].status, 'proposed');
  const result = await applyDecisions(f.api, f.env, NOW);
  assert.deepEqual(result.applied, [{ claim_id: 'C-1', decision: 'reject' }]);
  assert.equal(f.objects('Claims')[0].visibility, 'public');
  assert.equal(f.objects('Claims')[0].decision_reason, 'No reason recorded');
});

test('every atomic cell is an explicit string/number/bool, never an evaluated formula', async t => {
  const f = await setup(t, [claim('C-1', { new_value: '=SUM(1,2)', reviewer: '=editor()' })]);
  await applyDecisions(f.api, f.env, NOW);
  for (const request of f.batches.flat()) {
    const op = request.updateCells || request.appendCells;
    for (const r of op.rows) for (const c of r.values) {
      assert.deepEqual(Object.keys(c), ['userEnteredValue']);
      assert.equal(Object.keys(c.userEnteredValue).length, 1);
      assert.ok(['stringValue', 'numberValue', 'boolValue'].includes(Object.keys(c.userEnteredValue)[0]));
    }
  }
  assert.equal(f.objects('Targets')[0].amount_usd, '=SUM(1,2)');
  assert.equal(f.objects('Claims')[0].reviewer, '=editor()');
});

test('overlapping Worker crons use one shared coordinator and commit one decision/log', async t => {
  const f = await setup(t);
  coordinatorNamespace(f.env);
  await Promise.all([worker.scheduled({ cron: '*/10 * * * *' }, f.env, {}), worker.scheduled({ cron: '*/10 * * * *' }, f.env, {})]);
  assert.equal(f.objects('Change_Log').length, 1);
  assert.equal(f.objects('Claims')[0].status, 'merged');
  assert.equal(f.mock.log.sheetsWrites.filter(w => w.tab === 'Change_Log').length, 1);
});

test('a failing concurrent coordinator run does not poison the next queued run', async t => {
  const f = await setup(t);
  coordinatorNamespace(f.env);
  f.mock.faults.precommit = 1;
  const results = await Promise.allSettled([worker.scheduled({ cron: '*/10 * * * *' }, f.env, {}), worker.scheduled({ cron: '*/10 * * * *' }, f.env, {})]);
  assert.deepEqual(results.map(r => r.status), ['rejected', 'fulfilled']);
  assert.equal(f.objects('Change_Log').length, 1);
  assert.equal(f.objects('Claims')[0].status, 'merged');
  await worker.scheduled({ cron: '*/10 * * * *' }, f.env, {});
  assert.equal(f.objects('Change_Log').length, 1);
});

test('cron fails closed without the coordinator and no public maintenance route exists', async () => {
  await assert.rejects(worker.scheduled({ cron: '*/10 * * * *' }, {}, {}), /binding is required/);
  const health = await worker.fetch(new Request('https://offline.invalid/health'), {}, {});
  assert.equal(health.status, 200);
  const route = await worker.fetch(new Request('https://offline.invalid/run', { method: 'POST' }), {}, {});
  assert.equal(route.status, 404);
});

test('native cron config has one half-hourly backstop and unchanged decision/digest schedules', () => {
  const config = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const crons = config.match(/^crons\s*=\s*(\[[^\n]+\])/m);
  assert.ok(crons, 'native cron configuration exists');
  assert.deepEqual(JSON.parse(crons[1]), ['*/10 * * * *', '7,37 * * * *', '0 8 * * *']);
});

for (const cron of ['7,37 * * * *', '7 * * * *']) {
  test(`backstop ${cron} dispatches with a half-hourly reason without Sheet credentials`, async t => {
    const f = await setup(t, []);
    const env = { GITHUB_TOKEN: 'offline-test-token', GITHUB_REPO: 'offline/bonecensus', GITHUB_API: f.mock.url };
    coordinatorNamespace(env);
    await worker.scheduled({ cron }, env, {});
    assert.equal(f.mock.log.dispatches.length, 1);
    assert.equal(f.mock.log.dispatches[0].body.inputs.reason, 'half-hourly backstop');
    assert.equal(f.mock.log.sheetsWrites.length, 0);
  });

  test(`backstop ${cron} remains a successful no-op without dispatch or Sheet secrets`, async () => {
    const env = {};
    coordinatorNamespace(env);
    await worker.scheduled({ cron }, env, {});
  });
}

test('unknown cron is rejected before running or entering the coordinator queue', async () => {
  const env = {};
  const coordinator = coordinatorNamespace(env);
  const queue = coordinator.queue;
  coordinator.run = async () => assert.fail('unknown cron must not run');
  const response = await coordinator.fetch(new Request('https://decisions.internal/run', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cron: '37 * * * *' }),
  }));
  assert.equal(response.status, 400);
  assert.equal(coordinator.queue, queue);
  await assert.rejects(worker.scheduled({ cron: '37 * * * *' }, env, {}), /Coordinated cron failed/);
  assert.equal(coordinator.queue, queue);
});

test('Sheets mock validates all requests and rolls back an invalid late append; migration operations still work', async t => {
  const f = await setup(t);
  const before = structuredClone(f.mock.state);
  const id = f.mock.state.order.indexOf('Targets');
  const update = { updateCells: { start: { sheetId: id, rowIndex: 1, columnIndex: 1 }, rows: [{ values: [{ userEnteredValue: { numberValue: 40 } }] }], fields: 'userEnteredValue' } };
  await assert.rejects(f.api.batch([update, { appendCells: { sheetId: 999, rows: [], fields: 'userEnteredValue' } }]), /HTTP 400/);
  assert.deepEqual(f.mock.state, before);
  assert.equal(f.mock.log.sheetsWrites.length, 0);
  await f.api.batch([{ addSheet: { properties: { title: 'MigrationTest' } } }, { deleteDimension: { range: { sheetId: id, dimension: 'COLUMNS', startIndex: 6, endIndex: 7 } } }]);
  assert.ok(f.mock.state.order.includes('MigrationTest'));
  assert.equal(f.mock.state.tabs.Targets[0].length, 6);
});

test('source harvesting preserves curated exact flags, rejects lookalike hosts, and adds each exact URL once', async t => {
  const curated = 'https://sothebys.com/curated';
  const fake = 'https://sothebys.com.evil.example/report';
  const primary = 'https://catalog.sothebys.com/lot';
  const f = await setup(t, [claim('C-1', { decision: '', source_url: curated }), claim('C-2', { decision: '', source_url: fake }),
    claim('C-3', { decision: '', source_url: primary }), claim('C-4', { decision: '', source_url: primary })],
    { Sources: [{ source_id: 'SRC-00001', url: curated, domain: 'curated override', primary: 'FALSE', source_type: 'editor curated' }] });
  const before = [...f.mock.state.tabs.Sources[1]];
  const result = await applyDecisions(f.api, f.env, NOW);
  assert.equal(result.sources_added, 2);
  assert.deepEqual(f.mock.state.tabs.Sources[1], before);
  assert.equal(f.objects('Sources').find(s => s.url === fake).primary, 'FALSE');
  assert.equal(f.objects('Sources').find(s => s.url === primary).primary, 'TRUE');
  const retry = await applyDecisions(f.api, f.env, NOW);
  assert.equal(retry.sources_added, 0);
});

test('concurrent rejection-flush failure releases the coordinator queue for a successful retry', async t => {
  const f = await setup(t, [claim('C-1', { decision: 'reject' })]);
  coordinatorNamespace(f.env);
  f.mock.faults.valuesUpdate = 1;
  const results = await Promise.allSettled([worker.scheduled({ cron: '*/10 * * * *' }, f.env, {}), worker.scheduled({ cron: '*/10 * * * *' }, f.env, {})]);
  assert.deepEqual(results.map(r => r.status), ['rejected', 'fulfilled']);
  assert.equal(f.objects('Claims')[0].status, 'rejected');
  assert.equal(f.objects('Targets')[0].amount_usd, 10);
  assert.equal(f.objects('Change_Log').length, 0);
});

test('same-ID target edits after loading invalidate stale old values before commit', async t => {
  const f = await setup(t);
  interceptValues(f.api, tabs => {
    if (tabs.includes('Claims') && tabs.includes('Targets')) f.edit('Targets', 'record_id', 'T-1', { amount_usd: 15 });
  });
  const result = await applyDecisions(f.api, f.env, NOW);
  assert.equal(result.applied.length, 0);
  assert.match(result.blocked[0].reason, /Target row moved or changed/);
  assert.equal(f.objects('Targets')[0].amount_usd, 15);
  assert.equal(f.objects('Change_Log').length, 0);
  assert.equal(f.objects('Claims')[0].status, 'proposed');
});

test('a merge claim moved at preflight commits nothing and can be found safely on the next run', async t => {
  const f = await setup(t, [claim('C-1'), claim('C-other', { decision: '', record_id: 'T-2' })]);
  const values = f.api.values;
  interceptValues(f.api, tabs => {
    if (tabs.includes('Claims') && tabs.includes('Targets'))
      [f.mock.state.tabs.Claims[1], f.mock.state.tabs.Claims[2]] = [f.mock.state.tabs.Claims[2], f.mock.state.tabs.Claims[1]];
  });
  const result = await applyDecisions(f.api, f.env, NOW);
  assert.equal(result.applied.length, 0);
  assert.match(result.blocked[0].reason, /Claim row moved/);
  assert.equal(f.objects('Targets')[0].amount_usd, 10);
  assert.equal(f.objects('Change_Log').length, 0);
  f.api.values = values;
  const retry = await applyDecisions(f.api, f.env, NOW);
  assert.equal(retry.applied.length, 1);
  assert.equal(f.objects('Claims').find(c => c.claim_id === 'C-1').status, 'merged');
  assert.equal(f.objects('Claims').find(c => c.claim_id === 'C-other').status, 'proposed');
});

test('moved superseded IDs are freshly checked so unrelated claim rows cannot be overwritten', async t => {
  const f = await setup(t, [claim('C-1'), claim('C-old', { decision: '' }), claim('C-other', { decision: '', record_id: 'T-2' })]);
  interceptValues(f.api, tabs => {
    if (tabs.includes('Claims') && tabs.includes('Targets'))
      [f.mock.state.tabs.Claims[2], f.mock.state.tabs.Claims[3]] = [f.mock.state.tabs.Claims[3], f.mock.state.tabs.Claims[2]];
  });
  const result = await applyDecisions(f.api, f.env, NOW);
  assert.equal(result.applied.length, 0);
  assert.match(result.blocked[0].reason, /Claim row moved/);
  assert.ok(f.objects('Claims').every(c => c.status === 'proposed'));
  assert.equal(f.objects('Change_Log').length, 0);
});
