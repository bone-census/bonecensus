// Test double for every external service the pipeline calls. Never used in production.
//   Google OAuth token  POST /token
//   Google Sheets v4    /v4/spreadsheets/:id ...   (state in memory; formulas recalculated by LibreOffice via wb.py)
//   Turnstile           POST /turnstile/v0/siteverify   (token "pass" succeeds, anything else fails)
//   Supabase REST       POST /rest/v1/claim_contacts, GET/PATCH same
//   Resend              POST /emails
//   GitHub              POST /repos/:o/:r/actions/workflows/:w/dispatches
//   Inspection          GET /_state, GET /_log, POST /_save (body {path}) writes an xlsx copy
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WB = path.join(HERE, 'wb.py');

export function startMock({ xlsx, state, port = 0 }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mockgs-'));
  const stFile = path.join(tmp, 'state.json');
  if (!state) execFileSync('python3', [WB, 'load', xlsx, stFile]);
  const st = state ? structuredClone(state) : JSON.parse(fs.readFileSync(stFile, 'utf8'));
  let calc = null, dirty = true;
  const log = { sheetsWrites: [], emails: [], contacts: [], dispatches: [], turnstile: [] };
  const faults = { precommit: 0, responseLoss: 0, valuesUpdate: 0 };
  const recalc = () => {
    if (!dirty && calc) return;
    fs.writeFileSync(stFile, JSON.stringify(st));
    const out = path.join(tmp, 'calc.json');
    execFileSync('python3', [WB, 'calc', stFile, out]);
    calc = JSON.parse(fs.readFileSync(out, 'utf8')); dirty = false;
  };
  const tab = name => { if (!st.tabs[name]) throw Object.assign(new Error('no tab ' + name), { code: 400 }); return st.tabs[name]; };
  const colNum = s => [...s].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
  function parseRange(r) {
    const m = r.match(/^'?(.+?)'?(?:!([A-Z]+)(\d+)?(?::([A-Z]+)(\d+)?)?)?$/);
    if (!m) throw Object.assign(new Error('bad range ' + r), { code: 400 });
    return { tab: m[1], c0: m[2] ? colNum(m[2]) : 0, r0: m[3] ? Number(m[3]) - 1 : 0 };
  }
  const shown = (name, i, j, v, render) => {
    if (v && typeof v === 'object' && 'f' in v) return render === 'FORMULA' ? v.f : (calc && calc[name] && calc[name][i] ? calc[name][i][j] ?? null : null);
    return v;
  };
  function write(name, r0, c0, rows, userEntered) {
    const t = tab(name);
    rows.forEach((row, i) => {
      while (t.length <= r0 + i) t.push([]);
      const line = t[r0 + i];
      row.forEach((v, j) => {
        while (line.length <= c0 + j) line.push(null);
        line[c0 + j] = userEntered && typeof v === 'string' && v.startsWith('=') ? { f: v } : v;
      });
    });
    dirty = true;
    log.sheetsWrites.push({ tab: name, row: r0 + 1, col: c0, n: rows.length });
  }
  const typed = v => v === null || v === undefined || v === '' ? {} : typeof v === 'number' ? { effectiveValue: { numberValue: v } } : typeof v === 'boolean' ? { effectiveValue: { boolValue: v } } : { effectiveValue: { stringValue: String(v) } };

  // Stage and validate every request before publishing any state or write log.
  // A later invalid request must roll back earlier UpdateCells/AppendCells too.
  function stageBatch(requests) {
    const staged = structuredClone(st), writes = [];
    const bad = message => { throw Object.assign(new Error(message), { code: 400 }); };
    const sheetName = id => {
      if (!Number.isInteger(id) || !staged.order[id]) bad('unknown sheetId');
      return staged.order[id];
    };
    const rows = input => {
      if (!Array.isArray(input)) bad('invalid rows');
      return input.map(row => {
        if (!Array.isArray(row.values)) bad('invalid cells');
        return row.values.map(c => {
          const value = c.userEnteredValue;
          if (!value || Object.keys(value).length !== 1) bad('explicit cell value required');
          if (typeof value.stringValue === 'string') return value.stringValue;
          if (typeof value.numberValue === 'number' && Number.isFinite(value.numberValue)) return value.numberValue;
          if (typeof value.boolValue === 'boolean') return value.boolValue;
          if (typeof value.formulaValue === 'string') return { f: value.formulaValue };
          bad('invalid cell value');
        });
      });
    };
    const put = (name, r0, c0, data) => {
      if (!Number.isInteger(r0) || r0 < 0 || !Number.isInteger(c0) || c0 < 0 ||
          r0 + data.length > 5000 || data.some(row => c0 + row.length > 40)) bad('invalid cell bounds');
      const t = staged.tabs[name];
      data.forEach((row, i) => {
        while (t.length <= r0 + i) t.push([]);
        row.forEach((v, j) => {
          while (t[r0 + i].length <= c0 + j) t[r0 + i].push(null);
          t[r0 + i][c0 + j] = v;
        });
      });
      writes.push({ tab: name, row: r0 + 1, col: c0, n: data.length });
    };
    if (!Array.isArray(requests)) bad('requests required');
    for (const request of requests) {
      if (Object.keys(request).length !== 1) bad('one request operation required');
      if (request.addSheet) {
        const name = request.addSheet.properties?.title;
        if (!name || staged.tabs[name]) bad('invalid sheet title');
        staged.order.push(name); staged.tabs[name] = [];
      } else if (request.deleteDimension) {
        const range = request.deleteDimension.range, name = sheetName(range.sheetId);
        const { startIndex: a, endIndex: b } = range;
        if (range.dimension !== 'COLUMNS' || !Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b <= a || b > 40) bad('invalid dimension');
        staged.tabs[name].forEach(row => row.splice(a, b - a));
      } else if (request.updateCells) {
        const r = request.updateCells, start = r.start;
        if (!start || r.fields !== 'userEnteredValue') bad('invalid UpdateCells');
        put(sheetName(start.sheetId), start.rowIndex, start.columnIndex, rows(r.rows));
      } else if (request.appendCells) {
        const r = request.appendCells, name = sheetName(r.sheetId), t = staged.tabs[name];
        if (r.fields !== 'userEnteredValue') bad('invalid AppendCells');
        while (t.length && t[t.length - 1].every(v => v === null || v === '')) t.pop();
        put(name, t.length, 0, rows(r.rows));
      } else bad('unsupported request');
    }
    return { staged, writes };
  }

  async function body(req) { let s = ''; for await (const c of req) s += c; return s; }
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    try {
      const raw = await body(req);
      const j = raw && /json/.test(req.headers['content-type'] || '') ? JSON.parse(raw) : raw;
      const p = u.pathname;
      if (p === '/token') return send(200, { access_token: 'test-token', expires_in: 3600 });
      if (p === '/turnstile/v0/siteverify') { const f = new URLSearchParams(raw); log.turnstile.push(f.get('response')); return send(200, { success: f.get('response') === 'pass' }); }
      if (p.startsWith('/rest/v1/claim_contacts')) {
        if (!req.headers.apikey) return send(401, { message: 'no key' });
        if (req.method === 'POST') { const rows = Array.isArray(j) ? j : [j]; log.contacts.push(...rows.map(r => ({ ...r, notified_at: null }))); return send(201, {}); }
        if (req.method === 'GET') { const id = (u.searchParams.get('claim_id') || '').replace(/^eq\./, ''); return send(200, log.contacts.filter(c => c.claim_id === id)); }
        if (req.method === 'PATCH') { const id = (u.searchParams.get('claim_id') || '').replace(/^eq\./, ''); log.contacts.filter(c => c.claim_id === id).forEach(c => Object.assign(c, j)); return send(204, {}); }
      }
      if (p === '/emails') { log.emails.push(j); return send(200, { id: 'em_' + log.emails.length }); }
      if (/^\/repos\/.+\/dispatches$/.test(p)) { log.dispatches.push({ path: p, body: j }); res.writeHead(204); return res.end(); }
      if (p === '/_state') return send(200, st);
      if (p === '/_log') return send(200, log);
      if (p === '/_save') { fs.writeFileSync(stFile, JSON.stringify(st)); execFileSync('python3', [WB, 'save', stFile, j.path]); return send(200, { ok: true }); }
      if (p === '/_edit') { const r = parseRange(j.range); write(r.tab, r.r0, r.c0, j.values, true); return send(200, { ok: true }); }

      const m = p.match(/^\/v4\/spreadsheets\/([^/:]+)(.*)$/);
      if (!m) return send(404, { error: 'not mocked: ' + p });
      if (req.headers.authorization !== 'Bearer test-token') return send(401, { error: 'auth' });
      const rest = decodeURIComponent(m[2]);
      if (req.method === 'GET' && rest === '') {
        if (u.searchParams.get('includeGridData') === 'true') {
          recalc();
          const sheets = u.searchParams.getAll('ranges').map(r => parseRange(r).tab).map(name => ({
            properties: { title: name },
            data: [{ rowData: tab(name).map((row, i) => ({ values: row.map((v, jx) => typed(shown(name, i, jx, v))) })) }],
          }));
          return send(200, { sheets });
        }
        return send(200, { properties: { title: 'Bone Ledger Master Dataset' }, sheets: st.order.map((t, i) => ({ properties: { sheetId: i, title: t, gridProperties: { rowCount: 5000, columnCount: 40 } } })) });
      }
      if (req.method === 'GET' && rest === '/values:batchGet') {
        const render = u.searchParams.get('valueRenderOption');
        const hasFormula = name => tab(name).some(row => row.some(v => v && typeof v === 'object'));
        if (render !== 'FORMULA' && u.searchParams.getAll('ranges').some(r => hasFormula(parseRange(r).tab))) recalc();
        const valueRanges = u.searchParams.getAll('ranges').map(r => {
          const pr = parseRange(r);
          const rows = tab(pr.tab).slice(pr.r0).map((row, i) => row.slice(pr.c0).map((v, jx) => shown(pr.tab, pr.r0 + i, pr.c0 + jx, v, render)));
          return { range: r, values: rows.map(r2 => { const x = [...r2]; while (x.length && (x[x.length - 1] === null || x[x.length - 1] === '')) x.pop(); return x.map(v => v ?? ''); }) };
        });
        return send(200, { valueRanges });
      }
      if (req.method === 'POST' && rest === '/values:batchUpdate') {
        if (!['RAW', 'USER_ENTERED'].includes(j.valueInputOption)) return send(400, { error: 'valueInputOption' });
        if (faults.valuesUpdate > 0) { faults.valuesUpdate--; return send(503, { error: 'injected update failure' }); }
        for (const d of j.data) { const r = parseRange(d.range); write(r.tab, r.r0, r.c0, d.values, j.valueInputOption === 'USER_ENTERED'); }
        return send(200, { totalUpdatedCells: j.data.length });
      }
      const ap = rest.match(/^\/values\/(.+):append$/);
      if (req.method === 'POST' && ap) {
        const name = parseRange(ap[1]).tab, t = tab(name);
        while (t.length && t[t.length - 1].every(v => v === null || v === '')) t.pop();
        const at = t.length;
        write(name, at, 0, j.values, u.searchParams.get('valueInputOption') === 'USER_ENTERED');
        return send(200, { updates: { updatedRange: `'${name}'!A${at + 1}`, updatedRows: j.values.length } });
      }
      if (req.method === 'POST' && rest === ':batchUpdate') {
        const { staged, writes } = stageBatch(j.requests);
        if (faults.precommit > 0) { faults.precommit--; return send(503, { error: 'injected precommit failure' }); }
        st.order = staged.order; st.tabs = staged.tabs;
        log.sheetsWrites.push(...writes);
        dirty = true;
        if (faults.responseLoss > 0) { faults.responseLoss--; res.destroy(); return; }
        return send(200, { replies: [] });
      }
      return send(404, { error: 'not mocked: ' + req.method + ' ' + rest });
    } catch (e) { send(e.code || 500, { error: String(e.message) }); }
  });
  return new Promise(ok => server.listen(port, '127.0.0.1', () => ok({ server, url: `http://127.0.0.1:${server.address().port}`, state: st, log, faults, close: () => server.close() })));
}

// Run standalone:  node mock-google.mjs <xlsx> [port]
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const m = await startMock({ xlsx: process.argv[2], port: Number(process.argv[3] || 8787) });
  console.log('mock listening on', m.url);
}
