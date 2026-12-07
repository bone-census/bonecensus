// Pipeline test: Sheet -> exporter -> build, before and after the one-time Sheet migration.
//   node worker/test/pipeline.test.mjs <path to Bone_Ledger_Master.xlsx>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { startMock } from './mock-google.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SITE = path.join(REPO, 'site');
const XLSX = path.resolve(process.argv[2] || path.join(os.homedir(), 'bc/Bone_Ledger/Bone_Ledger_Master.xlsx'));
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const FAKE_SA = JSON.stringify({ client_email: 'test@example.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });

const mock = await startMock({ xlsx: XLSX });
const env = { ...process.env, SHEET_ID: 'test-sheet', SHEETS_BASE: mock.url, GOOGLE_TOKEN_URL: mock.url + '/token', GOOGLE_SA_READ: FAKE_SA, GOOGLE_SA_WRITE: FAKE_SA };
// Async on purpose: the mock server runs in this process and must keep answering.
export const exec = (cmd, args, { cwd, env: e }) => new Promise(res => {
  const c = spawn(cmd, args, { cwd, env: e }); let stdout = '', stderr = '';
  c.stdout.on('data', d => stdout += d); c.stderr.on('data', d => stderr += d);
  c.on('close', status => res({ status, stdout, stderr }));
});
const run = (cmd, args, opts = {}) => exec(cmd, args, { cwd: SITE, env: { ...env, ...(opts.env || {}) } });
const runRepo = (args, e = env) => exec('node', args, { cwd: REPO, env: e });
const readData = dir => Object.fromEntries(fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => [f, JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))]));
let pass = 0; const ok = (name, fn) => { fn(); pass++; console.log('  ok  ' + name); };

try {
  console.log('1. Exporter parity: Sheets API route equals workbook route');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-'));
  let r = await run('python3', ['tools/export_snapshot.py', XLSX, path.join(tmp, 'py')]); assert.equal(r.status, 0, r.stderr);
  r = await run('node', ['tools/export_sheet.mjs', path.join(tmp, 'js')]); assert.equal(r.status, 0, r.stderr);
  const py = readData(path.join(tmp, 'py')), js = readData(path.join(tmp, 'js'));
  ok('same files', () => assert.deepEqual(Object.keys(js).sort(), Object.keys(py).sort()));
  for (const f of Object.keys(py)) if (f !== '_dashboard.json') ok(`${f} identical (${py[f].rows.length} rows)`, () => assert.deepEqual(js[f], py[f]));
  ok('exporter log has counts only', () => assert.match(r.stdout.trim(), /^Exported published rows: \{[^}]*\} \| changes \d+ \| public claims \d+$/));

  console.log('2. Before migration the build must refuse to deploy');
  fs.rmSync(path.join(SITE, 'data'), { recursive: true, force: true });
  await run('node', ['tools/export_sheet.mjs', 'data']);
  r = await run('node', ['build.mjs'], { env: { REQUIRE_DASHBOARD: '1' } });
  ok('build exits non-zero', () => assert.notEqual(r.status, 0));
  ok('names the in_scope field', () => assert.match(r.stderr, /in_scope is not exported/));
  ok('names the missing Dashboard column', () => assert.match(r.stderr, /"published" column not found/));

  console.log('3. Migration: dry run writes nothing, apply needs the dated copy name');
  const writesBefore = mock.log.sheetsWrites.length;
  r = await runRepo(['tools/sheet_migrate.mjs']);
  ok('dry run succeeds', () => assert.equal(r.status, 0, r.stderr));
  ok('dry run writes nothing', () => assert.equal(mock.log.sheetsWrites.length, writesBefore));
  console.log(r.stdout.split('\n').map(l => '      ' + l).join('\n'));
  r = await runRepo(['tools/sheet_migrate.mjs', '--apply']);
  ok('apply without BACKUP_COPY_NAME refused', () => { assert.equal(r.status, 2); assert.match(r.stderr, /dated copy/); });
  r = await runRepo(['tools/sheet_migrate.mjs', '--apply'], { ...env, BACKUP_COPY_NAME: 'Bone Ledger Master Dataset backup 2026-11-28' });
  ok('apply succeeds', () => assert.equal(r.status, 0, r.stderr));
  const backup = fs.readdirSync(path.join(REPO, 'backups')).find(f => f.startsWith('sheet-before-migration-'));
  ok('local backup written with formulas', () => { const b = JSON.parse(fs.readFileSync(path.join(REPO, 'backups', backup), 'utf8')); assert.match(JSON.stringify(b.values.Dashboard), /COUNTA/); assert.equal(Object.keys(b.values).length, 21); });
  r = await runRepo(['tools/sheet_migrate.mjs']);
  ok('second dry run finds nothing left to do', () => assert.match(r.stdout, /apply 0 change/));
  const S = mock.state.tabs;
  const sales = S.Sales, h = sales[0];
  for (const id of ['S-0001', 'S-0006', 'S-0097']) ok(`${id} in_scope FALSE`, () => assert.equal(sales.find(x => x[0] === id)[h.indexOf('in_scope')], 'FALSE'));
  ok('Change_Log has 3 new rows', () => assert.equal(S.Change_Log.length, 3 + 3));
  ok('Claims column renamed', () => assert.equal(S.Claims[0][10], 'contributor_id'));
  ok('Contributors has no email column', () => assert.ok(!S.Contributors[0].includes('email')));
  ok('Files and Taxa tabs added', () => assert.ok(S.Files && S.Taxa));

  console.log('4. After migration the build ties out to the Dashboard');
  fs.rmSync(path.join(SITE, 'data'), { recursive: true, force: true });
  r = await run('node', ['tools/export_sheet.mjs', 'data']); assert.equal(r.status, 0, r.stderr);
  r = await run('node', ['build.mjs'], { env: { REQUIRE_DASHBOARD: '1' } });
  ok('build passes the tie-out', () => { assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /Tie-out passed on 14 Dashboard figures/); });
  console.log('      ' + (r.stdout + r.stderr).trim().split('\n').join('\n      '));
  const dash = JSON.parse(fs.readFileSync(path.join(SITE, 'data/_dashboard.json'), 'utf8')).dashboard;
  console.log('      Dashboard published:', JSON.stringify(Object.fromEntries(Object.entries(dash).filter(([, v]) => v !== 'not shown on the site'))));
  const home = fs.readFileSync(path.join(SITE, 'dist/index.html'), 'utf8');
  ok('home headline uses the Sheet scope rule', () => assert.match(home, /<h1>\d+ dinosaurs have gone to public auction since \d{4}\./));
  console.log('      ' + home.match(/<h1>(.*?)<\/h1>/)[1]);
  ok('footer uses the public role address without owner placeholders', () => {
    assert.match(home, /mailto:contact@bonecensus\.com/);
    assert.doesNotMatch(home, /\[owner named here\]/i);
  });
  const privacy = fs.readFileSync(path.join(SITE, 'dist/privacy/index.html'), 'utf8');
  ok('privacy accurately states preview email and newsletter limitations', () => {
    assert.match(privacy, /Automatic outcome emails are not enabled/);
    assert.match(privacy, /Newsletter sign-up is not connected/);
    assert.doesNotMatch(privacy, /\[contact address\]/);
  });
  ok('preview remains noindex', () => {
    assert.match(fs.readFileSync(path.join(SITE, 'dist/_headers'), 'utf8'), /noindex, nofollow/);
    assert.match(fs.readFileSync(path.join(SITE, 'dist/robots.txt'), 'utf8'), /Disallow: \//);
  });

  console.log('5. A Dashboard that disagrees stops the build');
  const pubCol = S.Dashboard[0].length - 1, row = S.Dashboard.findIndex(x => String(x[0]).trim() === 'sold');
  await fetch(mock.url + '/_edit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ range: `'Dashboard'!${String.fromCharCode(65 + pubCol)}${row + 1}`, values: [['=1']] }) });
  await run('node', ['tools/export_sheet.mjs', 'data']);
  r = await run('node', ['build.mjs'], { env: { REQUIRE_DASHBOARD: '1' } });
  ok('build exits non-zero and names the metric', () => { assert.notEqual(r.status, 0); assert.match(r.stderr, /Dashboard "sold" is 1, the site shows \d+/); });
  await fetch(mock.url + '/_save', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: path.join(tmp, 'migrated.xlsx') }) });
  console.log(`\n${pass} checks passed.`);
} finally { mock.close(); }
