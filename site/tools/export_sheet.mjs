#!/usr/bin/env node
// Reads the master Google Sheet with a read-only service account and writes data/*.json:
// published rows and public columns only, plus the Dashboard "published" column and Checks counts.
//
//   GOOGLE_SA_READ='<service account JSON>' SHEET_ID=<id> node tools/export_sheet.mjs data
//
// Output is the same shape as tools/export_snapshot.py (the workbook route), so build.mjs is unchanged by the source.
// This script prints counts only. It never prints row contents, because CI logs on a public repo are public.
import fs from 'node:fs';
import path from 'node:path';
import { sheetsClient, SCOPE_READ, toObjects } from '../../shared/google.js';
import { publicExport } from '../../shared/publish.js';

const out = process.argv[2] || 'data';
const need = k => { const v = process.env[k]; if (!v) { console.error(`Missing ${k}.`); process.exit(2); } return v; };
let sa;
try { sa = JSON.parse(need('GOOGLE_SA_READ')); } catch { console.error('GOOGLE_SA_READ is not valid JSON.'); process.exit(2); }

const api = sheetsClient({
  sa, scope: SCOPE_READ, spreadsheetId: need('SHEET_ID'),
  base: process.env.SHEETS_BASE || undefined, tokenUrl: process.env.GOOGLE_TOKEN_URL || undefined,
});

const first = await api.grid(['Config']);
const cfg = Object.fromEntries(toObjects(first.Config).map(r => [r.key, r.value]));
const feedTabs = String(cfg.feed_tabs || '').split(',').map(s => s.trim()).filter(Boolean);
if (!feedTabs.length) { console.error('Config.feed_tabs is empty.'); process.exit(1); }
const grid = { ...first, ...(await api.grid(['Fields', 'Dashboard', 'Checks', 'Change_Log', 'Claims', ...feedTabs])) };

const x = publicExport(grid);
fs.mkdirSync(out, { recursive: true });
for (const [tab, rows] of Object.entries(x.tabs)) fs.writeFileSync(path.join(out, tab + '.json'), JSON.stringify({ rows }));
fs.writeFileSync(path.join(out, '_dashboard.json'), JSON.stringify({ dashboard: x.dashboard, checks: x.checks }));
console.log('Exported published rows:', JSON.stringify(x.counts), '| changes', x.tabs.Changes.length, '| public claims', x.tabs.Claims.length);
