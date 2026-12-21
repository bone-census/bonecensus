// End to end: form POST -> Worker -> Claims row -> editor decision in the Sheet -> cron applies it ->
// Change_Log + record updated -> build dispatched -> export + build shows the change and still ties out.
//   node worker/test/inbox.test.mjs <path to Bone_Ledger_Master.xlsx>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { startMock } from './mock-google.mjs';
import worker, { DecisionCoordinator } from '../src/index.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SITE = path.join(REPO, 'site');
const XLSX = path.resolve(process.argv[2] || path.join(os.homedir(), 'bc/Bone_Ledger/Bone_Ledger_Master.xlsx'));
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const SA = JSON.stringify({ client_email: 'bc-write@example.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
const exec = (cmd, args, cwd, env) => new Promise(res => { const c = spawn(cmd, args, { cwd, env }); let o = '', e = ''; c.stdout.on('data', d => o += d); c.stderr.on('data', d => e += d); c.on('close', s => res({ status: s, stdout: o, stderr: e })); });

const mock = await startMock({ xlsx: XLSX });
const M = mock.url;
const kv = new Map();
const env = {
  SHEET_ID: 'test-sheet', GOOGLE_SA_WRITE: SA, SHEETS_BASE: M, GOOGLE_TOKEN_URL: M + '/token',
  TURNSTILE_SECRET: '1x0000000000000000000000000000000AA', TURNSTILE_VERIFY_URL: M + '/turnstile/v0/siteverify',
  SUPABASE_URL: M, SUPABASE_SERVICE_KEY: 'sb_secret_test', RESEND_API_KEY: 're_test', RESEND_BASE: M, MAIL_FROM: 'Bone Census <test@resend.dev>',
  EDITOR_EMAIL: 'editor@example.org', GITHUB_TOKEN: 'ghp_test', GITHUB_REPO: 'owner/bonecensus', GITHUB_API: M,
  ALLOWED_ORIGINS: 'https://bone-ledger.pages.dev,*.bone-ledger.pages.dev', SITE_BASE_URL: 'https://bone-ledger.pages.dev',
  NOTIFY_CONTRIBUTORS: 'true', IP_SALT: 'salt',
  RL: { get: async k => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } },
};
const coordinator = new DecisionCoordinator({}, env);
env.DECISIONS = {
  idFromName: name => { assert.equal(name, 'master-sheet'); return name; },
  get: id => { assert.equal(id, 'master-sheet'); return { fetch: (url, init) => coordinator.fetch(new Request(url, init)) }; },
};
const shellEnv = { ...process.env, SHEET_ID: 'test-sheet', SHEETS_BASE: M, GOOGLE_TOKEN_URL: M + '/token', GOOGLE_SA_READ: SA, GOOGLE_SA_WRITE: SA };
const waits = [];
const ctx = { waitUntil: p => waits.push(p) };
let ipN = 0;
const post = async (body, { origin = 'https://bone-ledger.pages.dev', ip = '203.0.113.' + (++ipN) } = {}) => {
  const r = await worker.fetch(new Request('https://inbox.example/claim', { method: 'POST', headers: { origin, 'content-type': 'application/json', 'cf-connecting-ip': ip }, body: JSON.stringify({ turnstile_token: 'pass', interest_type: 'none', ...body }) }), env, ctx);
  return { status: r.status, cors: r.headers.get('access-control-allow-origin'), ...(await r.json()) };
};
const cron = c => worker.scheduled({ cron: c }, env, ctx);
const edit = (range, values) => fetch(M + '/_edit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ range, values }) });
const S = () => mock.state.tabs;
const obj = tab => { const [h, ...rows] = S()[tab]; return rows.map((r, i) => Object.fromEntries([['_row', i + 2], ...h.map((k, j) => [k, r[j] ?? ''])])); };
const claimRow = id => obj('Claims').find(r => r.claim_id === id);
const col = (tab, name) => String.fromCharCode(65 + S()[tab][0].indexOf(name));
let pass = 0; const ok = async (name, fn) => { await fn(); pass++; console.log('  ok  ' + name); };

try {
  console.log('0. Apply the one-time Sheet migration to the test copy');
  let r = await exec('node', ['tools/sheet_migrate.mjs', '--apply'], REPO, { ...shellEnv, BACKUP_COPY_NAME: 'test copy' });
  assert.equal(r.status, 0, r.stderr);

  const sales = obj('Sales');
  const lot = sales.find(x => x.publish === 'TRUE' && x.channel === 'auction' && x.in_scope === 'TRUE' && x.outcome === 'Sold' && typeof x.price_premium_usd === 'number' && x.specimen_id && obj('Specimens').some(s => s.specimen_id === x.specimen_id && s.publish === 'TRUE'));
  const hidden = sales.find(x => x.publish !== 'TRUE');
  const spec = obj('Specimens').find(x => x.publish === 'TRUE' && !x.preparer);
  const newPrice = lot.price_premium_usd + 1000;
  console.log(`   test lot ${lot.sale_id} (${lot.price_premium_usd} -> ${newPrice}), hidden ${hidden.sale_id}, specimen ${spec.specimen_id}`);

  console.log('1. Edge: CORS, bot check, validation');
  await ok('preflight from the site allowed', async () => { const x = await worker.fetch(new Request('https://i/claim', { method: 'OPTIONS', headers: { origin: 'https://abc123.bone-ledger.pages.dev' } }), env, ctx); assert.equal(x.status, 204); });
  await ok('preflight from another origin refused', async () => { const x = await worker.fetch(new Request('https://i/claim', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } }), env, ctx); assert.equal(x.status, 403); });
  await ok('POST from another origin refused', async () => assert.equal((await post({}, { origin: 'https://evil.example' })).status, 403));
  await ok('failed bot check refused', async () => { const x = await post({ turnstile_token: 'nope', tab: 'Sales', record_id: lot.sale_id, field: 'city', new_value: 'X', source_url: 'https://a.org/x' }); assert.equal(x.status, 403); assert.match(x.error, /Bot check/); });
  await ok('non-claimable field refused', async () => assert.match((await post({ tab: 'Sales', record_id: lot.sale_id, field: 'sale_id', new_value: 'X', source_url: 'https://a.org/x' })).error, /cannot be corrected/));
  await ok('non-public field refused', async () => assert.match((await post({ tab: 'Sales', record_id: lot.sale_id, field: 'notes', new_value: 'X', source_url: 'https://a.org/x' })).error, /cannot be corrected/));
  await ok('unpublished record looks like no record', async () => { const x = await post({ tab: 'Sales', record_id: hidden.sale_id, field: 'city', new_value: 'X', source_url: 'https://a.org/x' }); assert.equal(x.status, 404); });
  await ok('formula-like value refused', async () => assert.match((await post({ tab: 'Sales', record_id: lot.sale_id, field: 'city', new_value: '=HYPERLINK("http://x")', source_url: 'https://a.org/x' })).error, /do not start/));
  await ok('price without a link refused', async () => assert.match((await post({ tab: 'Sales', record_id: lot.sale_id, field: 'price_premium_usd', new_value: '1', note: 'I was there', kind: 'first_hand', interest_type: 'worked_on', email: 'a@b.org' })).error, /needs a source link/));
  await ok('missing interest refused', async () => assert.match((await post({ tab: 'Sales', record_id: lot.sale_id, field: 'city', new_value: 'X', source_url: 'https://a.org/x', interest_type: '' })).error, /connection/));
  await ok('nothing written to Claims so far', async () => assert.equal(S().Claims.length, 1));

  console.log('2. Accepted claims');
  const SRC = 'https://www.sothebys.com/en/buy/auction/test-lot-result';
  const a = await post({ tab: 'Sales', record_id: lot.sale_id, field: 'price_premium_usd', new_value: newPrice.toLocaleString('en-US'), source_url: SRC, email: 'Contributor@Example.org', display: 'Dr Somebody Famous' }, { ip: '198.51.100.7' });
  await ok('sourced claim accepted with a CLM id', async () => { assert.equal(a.status, 200, JSON.stringify(a)); assert.match(a.claim_id, /^CLM-\d{6}-[A-Z0-9]{4}$/); assert.equal(a.cors, 'https://bone-ledger.pages.dev'); });
  const ca = claimRow(a.claim_id);
  await ok('Claims row: anonymous, no email, old value kept', async () => { assert.equal(ca.contributor_display, 'Anonymous'); assert.equal(ca.contributor_id, ''); assert.equal(ca.old_value, lot.price_premium_usd); assert.equal(ca.status, 'proposed'); assert.match(ca.auto_checks, /primary_source/); });
  await ok('no email anywhere in the Sheet', async () => assert.ok(!JSON.stringify(mock.state).toLowerCase().includes('contributor@example.org')));
  await ok('email and requested name stored in Supabase only', async () => assert.deepEqual(mock.log.contacts.map(c => [c.claim_id, c.email, c.display_requested]), [[a.claim_id, 'contributor@example.org', 'Dr Somebody Famous']]));
  await Promise.all(waits);
  await ok('editor alerted, without the contributor email', async () => { const e = mock.log.emails.at(-1); assert.deepEqual(e.to, ['editor@example.org']); assert.match(e.subject, new RegExp(a.claim_id)); assert.ok(!e.text.includes('contributor@')); });
  await ok('duplicate open claim flagged', async () => { const d = await post({ tab: 'Sales', record_id: lot.sale_id, field: 'price_premium_usd', new_value: newPrice.toLocaleString('en-US'), source_url: SRC }); assert.match(claimRow(d.claim_id).auto_checks, /DUPLICATE_OF_OPEN_CLAIM/); });
  const older = await post({ tab: 'Sales', record_id: lot.sale_id, field: 'price_premium_usd', new_value: String(newPrice + 5), source_url: 'https://example.com/other-report' });
  const fh = await post({ tab: 'Specimens', record_id: spec.specimen_id, field: 'preparer', new_value: 'Test Preparation Lab', kind: 'first_hand', interest_type: 'worked_on', note: 'I prepared it in 2019.', email: 'prep@example.org' });
  await ok('first-hand account without link accepted and held', async () => { assert.equal(fh.status, 200, JSON.stringify(fh)); assert.equal(fh.visibility, 'held'); assert.match(claimRow(fh.claim_id).auto_checks, /FIRST_HAND_UNVERIFIED_CONTACT/); });
  const fin = await post({ tab: 'Sales', record_id: lot.sale_id, field: 'outcome', new_value: 'Unknown', source_url: 'https://www.bonhams.com/x', interest_type: 'financial', interest_detail: 'I was the underbidder' });
  await ok('financial interest on a high-risk field needs two reviewers', async () => assert.match(claimRow(fin.claim_id).auto_checks, /NEEDS_SECOND_REVIEWER/));
  const rej = await post({ tab: 'Sales', record_id: lot.sale_id, field: 'city', new_value: 'Atlantis', source_url: 'https://example.com/atlantis' });
  await ok('rate limit: fourth claim from one network in a day refused', async () => {
    for (let i = 0; i < 3; i++) await post({ tab: 'Sales', record_id: lot.sale_id, field: 'sale_name', new_value: 'Name ' + i, source_url: 'https://example.com/n' + i }, { ip: '192.0.2.9' });
    const x = await post({ tab: 'Sales', record_id: lot.sale_id, field: 'sale_name', new_value: 'Name 4', source_url: 'https://example.com/n4' }, { ip: '192.0.2.9' });
    assert.equal(x.status, 429);
  });
  await ok('rate-limit keys hold no addresses', async () => assert.ok([...kv.keys()].every(k => /^rl:\d{4}-\d{2}-\d{2}:[0-9a-f]{24}$/.test(k))));

  console.log('3. Editor decides in the Sheet; the 10-minute job applies it');
  const dc = col('Claims', 'decision'), rc = col('Claims', 'reviewer'), src2 = col('Claims', 'second_reviewer'), reason = col('Claims', 'decision_reason');
  await edit(`'Claims'!${dc}${ca._row}`, [['merge_verified']]); await edit(`'Claims'!${rc}${ca._row}`, [['J. Editor']]);
  await edit(`'Claims'!${dc}${claimRow(fin.claim_id)._row}`, [['merge_reported']]); await edit(`'Claims'!${rc}${claimRow(fin.claim_id)._row}`, [['J. Editor']]);
  await edit(`'Claims'!${dc}${claimRow(rej.claim_id)._row}`, [['reject']]); await edit(`'Claims'!${reason}${claimRow(rej.claim_id)._row}`, [['The source is a novel.']]);
  await edit(`'Claims'!${dc}${claimRow(fh.claim_id)._row}`, [['merge_reported']]);
  const logBefore = S().Change_Log.length, srcBefore = S().Sources.length;
  await cron('*/10 * * * *');
  const sale = () => obj('Sales').find(x => x.sale_id === lot.sale_id);
  await ok('price written as a number', async () => assert.equal(sale().price_premium_usd, newPrice));
  await ok('row stays verified, source kept or added', async () => { assert.equal(sale().confidence, lot.confidence); assert.ok([sale().source_1, sale().source_2, sale().source_3].includes(SRC) || lot.source_3); });
  await ok('claim marked merged with reviewer and time', async () => { const c = claimRow(a.claim_id); assert.equal(c.status, 'merged'); assert.equal(c.merged_confidence, 'verified'); assert.equal(c.reviewer, 'J. Editor'); assert.ok(c.applied_at); });
  await ok('older open claim on the same field superseded', async () => assert.equal(claimRow(older.claim_id).status, 'superseded'));
  await ok('Change_Log rows appended (price + first-hand)', async () => { assert.equal(S().Change_Log.length, logBefore + 2); const l = obj('Change_Log').find(x => x.claim_id === a.claim_id); assert.equal(l.old_value, lot.price_premium_usd); assert.equal(l.new_value, newPrice); assert.equal(l.merged_by, 'J. Editor'); assert.equal(l.proposed_by, 'Anonymous'); });
  await ok('first-hand merged as reported, made public, reviewer defaults to "editor"', async () => { const c = claimRow(fh.claim_id); assert.equal(c.status, 'merged'); assert.equal(c.visibility, 'public'); assert.equal(c.reviewer, 'editor'); assert.equal(obj('Specimens').find(x => x.specimen_id === spec.specimen_id).preparer, 'Test Preparation Lab'); });
  await ok('rejected with reason', async () => assert.equal(claimRow(rej.claim_id).status, 'rejected'));
  await ok('financial claim blocked until a second reviewer', async () => { const c = claimRow(fin.claim_id); assert.equal(c.status, 'proposed'); assert.match(c.auto_checks, /BLOCKED: Needs two reviewers/); assert.equal(sale().outcome, lot.outcome); });
  await ok('new claim links added to Sources', async () => { assert.ok(S().Sources.length > srcBefore); assert.ok(obj('Sources').some(s => s.url === SRC && s.primary === 'TRUE')); });
  await ok('site build dispatched', async () => assert.equal(mock.log.dispatches.length, 1));
  await ok('contributor told, once', async () => { const sent = mock.log.emails.filter(e => e.to[0] === 'contributor@example.org'); assert.equal(sent.length, 1); assert.match(sent[0].subject, /was merged/); assert.ok(mock.log.contacts.find(c => c.claim_id === a.claim_id).notified_at); });
  await cron('*/10 * * * *');
  await ok('second run is idempotent (no repeat notes, no new log rows, no dispatch)', async () => { assert.equal((claimRow(fin.claim_id).auto_checks.match(/BLOCKED/g) || []).length, 1); assert.equal(S().Change_Log.length, logBefore + 2); assert.equal(mock.log.dispatches.length, 1); });
  await edit(`'Claims'!${src2}${claimRow(fin.claim_id)._row}`, [['j. editor']]);
  await cron('*/10 * * * *');
  await ok('same person as second reviewer refused', async () => assert.match(claimRow(fin.claim_id).auto_checks, /different person/));
  await edit(`'Claims'!${dc}${claimRow(fin.claim_id)._row}`, [['reject']]);
  await cron('*/10 * * * *');

  console.log('4. Rebuild: the site shows the change and still ties out to the Dashboard');
  fs.rmSync(path.join(SITE, 'data'), { recursive: true, force: true });
  r = await exec('node', ['tools/export_sheet.mjs', 'data'], SITE, shellEnv); assert.equal(r.status, 0, r.stderr);
  r = await exec('node', ['build.mjs'], SITE, { ...shellEnv, REQUIRE_DASHBOARD: '1', API_URL: 'https://inbox.example', TURNSTILE_SITEKEY: '1x00000000000000000000AA' });
  await ok('build passes the tie-out with the new price', async () => { assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /Tie-out passed/); });
  const salesJson = JSON.parse(fs.readFileSync(path.join(SITE, 'dist/data/sales.json'), 'utf8'));
  await ok('new price in the public data file', async () => assert.equal(salesJson.find(x => x.sale_id === lot.sale_id).price_premium_usd, newPrice));
  const corr = fs.readFileSync(path.join(SITE, 'dist/corrections/index.html'), 'utf8');
  await ok('Corrections page lists the merged and the rejected claim', async () => { assert.ok(corr.includes(a.claim_id) || corr.includes(newPrice.toLocaleString('en-US'))); assert.ok(corr.includes('Atlantis')); });
  await ok('no email and no requested display name on any page', async () => { const all = fs.readdirSync(path.join(SITE, 'dist'), { recursive: true }).filter(f => /\.(html|json|csv)$/.test(f)).map(f => fs.readFileSync(path.join(SITE, 'dist', f), 'utf8')).join(''); assert.ok(!/contributor@example|prep@example|Somebody Famous/i.test(all)); });
  await ok('form wired to the inbox', async () => assert.match(fs.readFileSync(path.join(SITE, 'dist/index.html'), 'utf8'), /data-api="https:\/\/inbox.example" data-turnstile="1x00000000000000000000AA"/));

  console.log('5. Daily digest and half-hourly backstop');
  const before = mock.log.emails.length;
  await cron('0 8 * * *');
  await ok('digest lists high-severity checks', async () => { assert.equal(mock.log.emails.length, before + 1); assert.match(mock.log.emails.at(-1).text, /Sales with no source link/); });
  await cron('7,37 * * * *');
  await ok('backstop dispatches a build', async () => assert.equal(mock.log.dispatches.at(-1).body.inputs.reason, 'half-hourly backstop'));
  console.log(`\n${pass} checks passed.`);
} finally { mock.close(); }
