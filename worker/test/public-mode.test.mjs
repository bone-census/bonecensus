// Exercise the real generator without reading or writing site/data or site/dist.
//   node --test worker/test/public-mode.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SITE = fileURLToPath(new URL('../../site/', import.meta.url));
const TABS = ['Sales', 'Specimens', 'Custody', 'Entities', 'Relationships', 'Grants', 'Calendar', 'Wanted', 'Changes', 'Claims'];

test('only the exact PUBLIC=1 value allows indexing', async t => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-public-mode-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  fs.copyFileSync(path.join(SITE, 'build.mjs'), path.join(fixture, 'build.mjs'));
  fs.cpSync(path.join(SITE, 'assets'), path.join(fixture, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(fixture, 'data'));
  const source = 'https://example.test/source';
  const rows = {
    Sales: [{ sale_id: 'S-TEST', specimen_id: 'specimen-test', lot_title: 'Test dinosaur', channel: 'auction', in_scope: 'TRUE', outcome: 'Sold', date: '2020-01-01', price_premium_usd: 1000, source_1: source }],
    Specimens: [{ specimen_id: 'specimen-test', name: 'Test dinosaur', source_1: source }],
  };
  for (const tab of TABS) {
    fs.writeFileSync(path.join(fixture, 'data', tab + '.json'), JSON.stringify({ rows: rows[tab] || [] }));
  }

  // Use the same output directory for every build, so a public-to-staging
  // rebuild must restore the guard files instead of reusing public output.
  const cases = [undefined, '', '0', 'false', 'true', 'TRUE', '01', ' 1', '1 ', '1', 'false'];
  for (const [index, value] of cases.entries()) {
    const label = value === undefined ? 'unset' : JSON.stringify(value);
    await t.test(`PUBLIC ${label}${index === cases.length - 1 ? ' after a public build' : ''}`, () => {
      const env = { ...process.env, API_URL: '', TURNSTILE_SITEKEY: '' };
      delete env.PUBLIC;
      delete env.REQUIRE_DASHBOARD;
      if (value !== undefined) env.PUBLIC = value;
      const built = spawnSync(process.execPath, ['build.mjs'], { cwd: fixture, env, encoding: 'utf8', timeout: 30_000 });
      assert.ifError(built.error);
      assert.equal(built.status, 0, built.stderr || built.stdout);
      const out = path.join(fixture, 'dist');
      assert.ok(fs.existsSync(path.join(out, 'index.html')));
      assert.ok(fs.existsSync(path.join(out, 'specimens', 'test', 'index.html')));
      assert.match(fs.readFileSync(path.join(out, 'build-hash.txt'), 'utf8'), /^[a-f0-9]{64} \d{4}-\d{2}-\d{2}\n$/);
      if (value === '1') {
        assert.equal(fs.existsSync(path.join(out, 'robots.txt')), false);
        assert.equal(fs.existsSync(path.join(out, '_headers')), false);
      } else {
        assert.equal(fs.readFileSync(path.join(out, 'robots.txt'), 'utf8'), 'User-agent: *\nDisallow: /\n');
        assert.equal(fs.readFileSync(path.join(out, '_headers'), 'utf8'), '/*\n  X-Robots-Tag: noindex, nofollow\n');
      }
    });
  }

  await t.test('fonts are local at every page depth and nested font assets and licenses are copied intact', () => {
    const out = path.join(fixture, 'dist');
    const fontDir = path.join(out, 'assets', 'fonts');
    const css = fs.readFileSync(path.join(fontDir, 'fonts.css'), 'utf8');
    assert.doesNotMatch(css, /(?:https?:)?\/\/|@import/);
    const faces = [...css.matchAll(/@font-face\s*\{([^}]+)\}/g)].map(match => match[1]);
    assert.equal(faces.length, 26, 'preserve every original language and symbol subset');
    const weights = new Set();
    const fontFiles = new Set();
    for (const face of faces) {
      const family = face.match(/font-family:\s*'([^']+)'/)[1];
      const style = face.match(/font-style:\s*([^;]+)/)[1];
      const weight = face.match(/font-weight:\s*([^;]+)/)[1];
      weights.add(`${family}:${style}:${weight}`);
      assert.match(face, /font-display:\s*swap;/);
      assert.match(face, /unicode-range:\s*U\+/);
      const file = face.match(/src:\s*url\(\.\/([\w.-]+\.woff2)\) format\('woff2'\)/)[1];
      fontFiles.add(file);
      assert.equal(fs.readFileSync(path.join(fontDir, file)).subarray(0, 4).toString(), 'wOF2');
    }
    assert.deepEqual([...weights].sort(), [
      'IBM Plex Mono:normal:400', 'IBM Plex Mono:normal:500',
      'Inter:italic:400', 'Inter:normal:400 650',
    ]);
    assert.equal(fontFiles.size, 26);
    assert.deepEqual(fs.readdirSync(fontDir).sort(), fs.readdirSync(path.join(SITE, 'assets', 'fonts')).sort());
    for (const file of fs.readdirSync(fontDir)) {
      assert.deepEqual(fs.readFileSync(path.join(fontDir, file)), fs.readFileSync(path.join(SITE, 'assets', 'fonts', file)), file);
    }
    for (const file of ['OFL-Inter.txt', 'OFL-IBM-Plex-Mono.txt']) {
      assert.match(fs.readFileSync(path.join(fontDir, file), 'utf8'), /SIL OPEN FONT LICENSE Version 1\.1/);
    }
    for (const file of fs.readdirSync(out, { recursive: true }).filter(file => file.endsWith('.html'))) {
      const html = fs.readFileSync(path.join(out, file), 'utf8');
      assert.doesNotMatch(html, /fonts\.(?:googleapis|gstatic)\.com/);
      const href = html.match(/<link rel="stylesheet" href="([^"]*assets\/fonts\/fonts\.css)">/)[1];
      assert.equal(path.resolve(path.dirname(path.join(out, file)), href), path.join(fontDir, 'fonts.css'), file);
    }
  });
});
