// Local integration only (requires Python/openpyxl); NOT part of portable npm test.
// node worker/test/public-export-parity.mjs
// Uses a synthetic workbook and a loopback-only Sheets API double, never a real Sheet.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicExport } from '../../shared/publish.js';
import { append, correction, fixture, mixedFixture } from './public-export.fixture.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-export-parity-'));
const writeWorkbook = `import json, sys, openpyxl
wb = openpyxl.Workbook(); wb.remove(wb.active)
for tab, rows in json.load(open(sys.argv[1])).items():
    ws = wb.create_sheet(tab)
    for i, row in enumerate(rows, 1):
        for j, value in enumerate(row, 1):
            if value is None: continue
            c = ws.cell(i, j, value)
            if isinstance(value, str): c.data_type = 's'
wb.save(sys.argv[2])
`;
const expected = grid => {
  const x = publicExport(grid);
  return { ...Object.fromEntries(Object.entries(x.tabs).map(([tab, rows]) => [tab + '.json', { rows }])),
    '_dashboard.json': { dashboard: x.dashboard, checks: x.checks } };
};
const readData = dir => Object.fromEntries(fs.readdirSync(dir).filter(f => f.endsWith('.json'))
  .map(f => [f, JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))]));
const sync = (command, args) => {
  const r = spawnSync(command, args, { cwd: REPO, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(r.error); assert.equal(r.status, 0, r.stderr || r.stdout); return r;
};
const run = (command, args, options = {}) => new Promise((resolve, reject) => {
  const c = spawn(command, args, { cwd: REPO, ...options }); let stdout = '', stderr = '';
  c.stdout.on('data', d => stdout += d); c.stderr.on('data', d => stderr += d);
  c.on('error', reject); c.on('close', status => resolve({ status, stdout, stderr }));
});
let server;
try {
  const cases = [['mixed privacy and link-drop cases', mixedFixture()]];
  for (const published of [true, false]) {
    const grid = fixture(); append(grid, 'Claims', correction('DUP')); append(grid, 'Change_Log', correction('DUP'));
    append(grid, 'Sales', { sale_id: 'S-TEST', publish: published, city: 'PRIVATE-DUP' });
    cases.push([`duplicate target (publish=${published})`, grid]);
  }
  for (const edit of ['unpublish', 'private field', 'remove feed', 'remove target tab', 'missing Fields', 'stable first header', 'empty first header']) {
    const grid = fixture(); append(grid, 'Claims', correction('HISTORY')); append(grid, 'Change_Log', correction('HISTORY'));
    if (edit === 'unpublish') grid.Sales[1][1] = false;
    if (edit === 'private field') grid.Fields.find(r => r[0] === 'Sales' && r[1] === 'city')[2] = false;
    if (edit === 'remove feed') grid.Config[1][1] = 'Wanted';
    if (edit === 'remove target tab') delete grid.Sales;
    if (edit === 'missing Fields') delete grid.Fields;
    if (edit === 'stable first header') grid.Sales[0][0] = 'stable_key';
    if (edit === 'empty first header') grid.Sales[0][0] = null;
    cases.push([edit, grid]);
  }
  for (const [index, [name, grid]] of cases.entries()) {
    const input = path.join(tmp, `grid-${index}.json`), workbook = path.join(tmp, `synthetic-${index}.xlsx`);
    const output = path.join(tmp, `python-${index}`);
    fs.writeFileSync(input, JSON.stringify(grid)); sync('python3', ['-c', writeWorkbook, input, workbook]);
    const r = sync('python3', ['site/tools/export_snapshot.py', workbook, output]);
    assert.deepEqual(readData(output), expected(grid), name);
    assert.match(r.stdout, /^Exported published rows: \{[^}]*\} \| changes \d+ \| public claims \d+ \| dashboard calculated\s*$/);
    console.log('  ok  Node/Python parity: ' + name);
  }

  // Exercise the actual read-only Node CLI. Explicit loopback endpoints override
  // any inherited credentials/URLs; only ephemeral, synthetic credentials exist.
  const grid = cases[0][1]; let writes = 0;
  const typed = v => v == null ? {} : { effectiveValue: typeof v === 'boolean' ? { boolValue: v }
    : typeof v === 'number' ? { numberValue: v } : { stringValue: v } };
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && url.pathname === '/token') return res.end(JSON.stringify({ access_token: 'synthetic-token' }));
    if (req.method !== 'GET') { writes++; res.statusCode = 405; return res.end('{}'); }
    const sheets = url.searchParams.getAll('ranges').map(range => {
      const tab = range.replace(/^'|'$/g, '');
      return { properties: { title: tab }, data: [{ rowData: (grid[tab] || []).map(row => ({ values: row.map(typed) })) }] };
    });
    res.end(JSON.stringify({ sheets }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const env = { ...process.env, SHEET_ID: 'synthetic-sheet', SHEETS_BASE: url, GOOGLE_TOKEN_URL: url + '/token',
    GOOGLE_SA_READ: JSON.stringify({ client_email: 'synthetic@example.invalid', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }),
    API_URL: '', TURNSTILE_SITEKEY: '', PUBLIC: '0', REQUIRE_DASHBOARD: '1' };
  const site = path.join(tmp, 'site'), data = path.join(site, 'data'); fs.mkdirSync(site);
  fs.copyFileSync(path.join(REPO, 'site/build.mjs'), path.join(site, 'build.mjs'));
  fs.cpSync(path.join(REPO, 'site/assets'), path.join(site, 'assets'), { recursive: true });
  const exported = await run(process.execPath, ['site/tools/export_sheet.mjs', data], { env });
  assert.equal(exported.status, 0, exported.stderr);
  assert.deepEqual(readData(data), expected(grid)); assert.equal(writes, 0);
  assert.match(exported.stdout, /^Exported published rows: \{[^}]*\} \| changes \d+ \| public claims \d+\s*$/);
  console.log('  ok  real Node exporter CLI: all JSON matches; no Sheet writes; counts-only log');
  const built = await run(process.execPath, ['build.mjs'], { cwd: site, env });
  assert.equal(built.status, 0, built.stderr); assert.match(built.stdout, /Tie-out passed on 14 Dashboard figures/);
  const corrections = fs.readFileSync(path.join(site, 'dist/corrections/index.html'), 'utf8');
  assert.doesNotMatch(corrections, /PRIVATE-|private@example|DENIED/);
  assert.match(corrections, /New city|city/); assert.match(corrections, /Source correction/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(site, 'dist/data/sales.json'), 'utf8'))[0].price_premium_usd, 0);
  console.log('  ok  unchanged real generator: privacy holds; published corrections rendered; 14 Dashboard metrics tie out');
  const dashboard = JSON.parse(fs.readFileSync(path.join(data, '_dashboard.json'), 'utf8'));
  dashboard.dashboard.sold = 2;
  fs.writeFileSync(path.join(data, '_dashboard.json'), JSON.stringify(dashboard));
  const failed = await run(process.execPath, ['build.mjs'], { cwd: site, env });
  assert.notEqual(failed.status, 0); assert.match(failed.stderr, /Dashboard "sold" is 2, the site shows 1/);
  console.log('  ok  Dashboard mismatch still stops the build');
  console.log(`\n${cases.length} synthetic Node/Python parity cases and 3 integration checks passed.`);
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
}
