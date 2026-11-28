#!/usr/bin/env node
// One-time, owner-approved changes to the master Sheet (approved 28 Nov 2026). Idempotent: safe to re-run.
//
//   GOOGLE_SA_WRITE='<json>' SHEET_ID=<id> node tools/sheet_migrate.mjs            # dry run: prints the plan
//   GOOGLE_SA_WRITE='<json>' SHEET_ID=<id> BACKUP_COPY_NAME="Bone Ledger Master Dataset backup 2026-11-28" \
//     node tools/sheet_migrate.mjs --apply                                         # applies it
//
// --apply refuses to run without BACKUP_COPY_NAME, the name of the dated copy the owner made first.
// It also writes a local JSON backup (formulas included) of every tab to backups/ (never committed).
import fs from 'node:fs';
import { sheetsClient, SCOPE_WRITE, toObjects, colLetter } from '../shared/google.js';

const APPLY = process.argv.includes('--apply');
const env = k => process.env[k] || '';
if (!env('GOOGLE_SA_WRITE') || !env('SHEET_ID')) { console.error('Set GOOGLE_SA_WRITE and SHEET_ID.'); process.exit(2); }
if (APPLY && !env('BACKUP_COPY_NAME')) { console.error('Refusing to apply: make the dated copy of the Sheet first and pass its name in BACKUP_COPY_NAME.'); process.exit(2); }
const api = sheetsClient({ sa: JSON.parse(env('GOOGLE_SA_WRITE')), scope: SCOPE_WRITE, spreadsheetId: env('SHEET_ID'), base: env('SHEETS_BASE') || undefined, tokenUrl: env('GOOGLE_TOKEN_URL') || undefined });

const TODAY = new Date().toISOString().slice(0, 10);
const P = { S: '(Sales!$AG$2:$AG$5000&""="TRUE")', Sp: '(Specimens!$AC$2:$AC$5000&""="TRUE")', C: '(Custody!$L$2:$L$5000&""="TRUE")', E: '(Entities!$Q$2:$Q$5000&""="TRUE")', R: '(Relationships!$L$2:$L$5000&""="TRUE")', G: '(Grants!$N$2:$N$5000&""="TRUE")' };
const LOT = '(Sales!$L$2:$L$5000="auction")*(Sales!$M$2:$M$5000&""="TRUE")';
const FAILED = '((Sales!$W$2:$W$5000="Unsold")+(Sales!$W$2:$W$5000="Withdrawn")+(Sales!$W$2:$W$5000="Pre-empted")+(Sales!$W$2:$W$5000="Sold, later voided"))';
const LAW = '((Entities!$D$2:$D$5000="law")+(Entities!$D$2:$D$5000="regulator"))';
// Dashboard "published" column: same definition as "value", restricted to rows with publish = TRUE.
const PUBLISHED = {
  'Sales rows': `=SUMPRODUCT((Sales!$A$2:$A$5000<>"")*${P.S})`,
  'of which public auction lots in scope': `=SUMPRODUCT(${LOT}*${P.S})`,
  'sold': `=SUMPRODUCT(${LOT}*(Sales!$W$2:$W$5000="Sold")*${P.S})`,
  'result unknown': `=SUMPRODUCT(${LOT}*(Sales!$W$2:$W$5000="Unknown")*${P.S})`,
  'total of priced sales, US$': `=SUMPRODUCT((Sales!$W$2:$W$5000="Sold")*${P.S},Sales!$T$2:$T$5000)`,
  'Specimens': `=SUMPRODUCT((Specimens!$A$2:$A$5000<>"")*${P.Sp})`,
  'Custody events': `=SUMPRODUCT((Custody!$A$2:$A$5000<>"")*${P.C})`,
  'People and organisations': `=SUMPRODUCT((Entities!$A$2:$A$5000<>"")*${P.E})`,
  'Relationships': `=SUMPRODUCT((Relationships!$A$2:$A$5000<>"")*${P.R})`,
  'Grants': `=SUMPRODUCT((Grants!$A$2:$A$5000<>"")*${P.G})`,
  'total awarded, US$': `=SUMPRODUCT(${P.G}*1,Grants!$F$2:$F$5000)`,
  'Share of sales rows marked verified': `=IFERROR(SUMPRODUCT((Sales!$AA$2:$AA$5000="verified")*${P.S})/SUMPRODUCT((Sales!$A$2:$A$5000<>"")*${P.S}),0)`,
  'Open questions (Wanted)': '=COUNTIF(Wanted!$F$2:$F$5000,"open")',
  'Changes logged': '=COUNTA(Change_Log!$A$2:$A$5000)',
};
const NEW_ROWS = [
  ['Auction lots in scope that did not sell', `=SUMPRODUCT(${LOT}*${FAILED})`, `=SUMPRODUCT(${LOT}*${FAILED}*${P.S})`],
  ['Total of sold auction lots in scope, US$', `=SUMPRODUCT(${LOT}*(Sales!$W$2:$W$5000="Sold"),Sales!$T$2:$T$5000)`, `=SUMPRODUCT(${LOT}*(Sales!$W$2:$W$5000="Sold")*${P.S},Sales!$T$2:$T$5000)`],
  ['Laws, cases and regulators', `=SUMPRODUCT((Entities!$A$2:$A$5000<>"")*${LAW})`, `=SUMPRODUCT((Entities!$A$2:$A$5000<>"")*${LAW}*${P.E})`],
];
const NEW_CHECK = ['Lots marked in scope that are eggs or Upcoming', 'high',
  '=SUMPRODUCT((Sales!$M$2:$M$5000&""="TRUE")*(((Sales!$W$2:$W$5000="Upcoming")+ISNUMBER(SEARCH("egg",Sales!$K$2:$K$5000)))>0))',
  'Set in_scope to FALSE. Eggs are not counted as lots. An Upcoming lot comes into scope when its result is recorded.'];
const OUT_OF_SCOPE = ['S-0001', 'S-0006', 'S-0097'];
const METRICS_COLS = ['accounts_total', 'accounts_member', 'accounts_contributor', 'accounts_trusted', 'accounts_editor', 'comments_posted', 'downloads', 'pageviews', 'visitors', 'newsletter_subscribers'];
const NEW_TABS = {
  Files: ['file_id', 'title', 'description', 'date', 'version', 'licence', 'format', 'size_bytes', 'access', 'storage_key', 'sha256', 'publish', 'source_1', 'notes'],
  Taxa: ['taxon', 'period', 'clade', 'confidence', 'source_1', 'publish', 'notes'],
};
const NEW_FIELDS = {
  Files: { public: ['file_id', 'title', 'description', 'date', 'version', 'licence', 'format', 'size_bytes', 'access', 'sha256', 'source_1'] },
  Taxa: { public: ['taxon', 'period', 'clade', 'confidence', 'source_1'] },
};

const meta = await api.meta();
const sheetId = Object.fromEntries(meta.sheets.map(s => [s.properties.title, s.properties.sheetId]));
const touched = ['Sales', 'Fields', 'Config', 'Dashboard', 'Checks', 'Claims', 'Contributors', 'Metrics_Weekly', 'Change_Log'];
const raw = await api.values(touched);              // values (for logic)
const T = Object.fromEntries(touched.map(t => [t, toObjects(raw[t])]));
const head = t => (raw[t][0] || []).map(String);
const plan = [], writes = [], formulas = [], requests = [], logRows = [];
const note = s => plan.push(s), skipped = [];

// 1. Scope rule: eggs and Upcoming lots out of scope (in the Sheet, not in code)
const sh = head('Sales'), inScopeCol = colLetter(sh.indexOf('in_scope'));
for (const id of OUT_OF_SCOPE) {
  const r = T.Sales.find(x => x.sale_id === id);
  if (!r) { skipped.push(`Sales ${id}: not found`); continue; }
  if (String(r.in_scope).toUpperCase() === 'FALSE') { skipped.push(`Sales ${id}: in_scope already FALSE`); continue; }
  writes.push({ range: `'Sales'!${inScopeCol}${r._row}`, values: [['FALSE']] });
  logRows.push({ tab: 'Sales', record_id: id, field: 'in_scope', old_value: String(r.in_scope), new_value: 'FALSE', reason: 'Scope rule: egg nests and announced (Upcoming) lots are not counted as auction lots. Owner decision, 28 Nov 2026.' });
  note(`Sales ${id} (${r.element || 'no element'}, ${r.outcome}): in_scope ${r.in_scope} -> FALSE`);
}
// 2. Fields: Sales.in_scope becomes public, so the site can apply the Sheet's rule
const fh = head('Fields');
const fIn = T.Fields.find(f => f.tab === 'Sales' && f.column === 'in_scope');
if (fIn && String(fIn.public).toUpperCase() !== 'TRUE') { writes.push({ range: `'Fields'!${colLetter(fh.indexOf('public'))}${fIn._row}`, values: [['TRUE']] }); note('Fields Sales.in_scope: public FALSE -> TRUE'); }
// 3. Config site_name
const cfgRow = T.Config.find(r => r.key === 'site_name');
if (cfgRow && cfgRow.value !== 'Bone Census') { writes.push({ range: `'Config'!${colLetter(head('Config').indexOf('value'))}${cfgRow._row}`, values: [['Bone Census']] }); note(`Config site_name: "${cfgRow.value}" -> "Bone Census"`); }
// 4. Dashboard: "published" column and three rows the site shows
const dh = head('Dashboard');
let pc = dh.findIndex(h => /^published/i.test(h));
if (pc < 0) { pc = dh.length; formulas.push({ range: `'Dashboard'!${colLetter(pc)}1`, values: [['published (rows with publish = TRUE)']] }); note(`Dashboard: add column ${colLetter(pc)} "published"`); }
let nf = 0;
raw.Dashboard.slice(1).forEach((r, i) => {
  const label = String(r[0] ?? '').trim(); if (!label) return;
  const f = PUBLISHED[label] ?? 'not shown on the site';
  if ((r[pc] ?? '') === '') { formulas.push({ range: `'Dashboard'!${colLetter(pc)}${i + 2}`, values: [[f]] }); nf++; }
});
if (nf) note(`Dashboard: fill ${nf} cells of the published column (formulas for figures the site shows, "not shown on the site" for the rest)`);
const haveLabels = new Set(raw.Dashboard.map(r => String(r[0] ?? '').trim()));
let next = raw.Dashboard.length + 1;
for (const [label, b, c] of NEW_ROWS) if (!haveLabels.has(label)) { formulas.push({ range: `'Dashboard'!A${next}:${colLetter(pc)}${next}`, values: [[label, b, ...Array(pc - 2).fill(''), c]] }); note(`Dashboard: add row ${next} "${label}"`); next++; }
// 5. Checks: guard for the scope rule
if (!T.Checks.some(r => r.check === NEW_CHECK[0])) { formulas.push({ range: `'Checks'!A${raw.Checks.length + 1}:D${raw.Checks.length + 1}`, values: [NEW_CHECK] }); note(`Checks: add "${NEW_CHECK[0]}" (high)`); }
// 6. No contributor emails in the Sheet
const ch = head('Claims');
if (ch.includes('contributor_email')) { writes.push({ range: `'Claims'!${colLetter(ch.indexOf('contributor_email'))}1`, values: [['contributor_id']] }); note('Claims: rename column contributor_email -> contributor_id'); }
const cth = head('Contributors');
if (cth.includes('email')) {
  if (T.Contributors.length) { console.error('Contributors has rows; not deleting its email column automatically.'); process.exit(1); }
  requests.push({ deleteDimension: { range: { sheetId: sheetId.Contributors, dimension: 'COLUMNS', startIndex: cth.indexOf('email'), endIndex: cth.indexOf('email') + 1 } } });
  note('Contributors: delete empty email column (emails live in the accounts database only)');
}
// 7. Metrics_Weekly columns
const mh = head('Metrics_Weekly'), addM = METRICS_COLS.filter(c => !mh.includes(c));
if (addM.length) { writes.push({ range: `'Metrics_Weekly'!${colLetter(mh.length)}1:${colLetter(mh.length + addM.length - 1)}1`, values: [addM] }); note(`Metrics_Weekly: add ${addM.join(', ')}`); }
// 8. Files and Taxa tabs, and their Fields rows
const fieldRows = [];
for (const [tab, cols] of Object.entries(NEW_TABS)) {
  if (!(tab in sheetId)) { requests.push({ addSheet: { properties: { title: tab, gridProperties: { frozenRowCount: 1 } } } }); note(`Add tab ${tab}: ${cols.join(', ')}`); }
  if (!T.Fields.some(f => f.tab === tab)) for (const c of cols) fieldRows.push([tab, c, c.replace(/_/g, ' ').replace(/^./, x => x.toUpperCase()), NEW_FIELDS[tab].public.includes(c) ? 'TRUE' : 'FALSE', 'FALSE', 'medium', 'FALSE', 'FALSE', 'FALSE']);
}
if (fieldRows.length) note(`Fields: add ${fieldRows.length} rows for Files and Taxa`);
// 9. Change_Log rows for record-level changes
const maxId = Math.max(0, ...T.Change_Log.map(r => Number(String(r.change_id).match(/(\d+)$/)?.[1] || 0)));
const lh = head('Change_Log');
const logValues = logRows.map((r, i) => lh.map(h => ({ ...r, change_id: 'CH-' + String(maxId + i + 1).padStart(6, '0'), timestamp: new Date().toISOString(), proposed_by: 'staff', merged_by: 'owner-approved migration' })[h] ?? ''));
if (logValues.length) note(`Change_Log: ${logValues.length} rows`);

console.log((APPLY ? 'Applying' : 'Dry run. Would apply') + ` ${plan.length} change(s)` + (plan.length ? ':\n  ' + plan.join('\n  ') : '.') + (skipped.length ? '\nAlready done: ' + skipped.join('; ') : ''));
if (!APPLY) process.exit(0);

fs.mkdirSync('backups', { recursive: true });
const formulasNow = await api.values(meta.sheets.map(s => s.properties.title), 'FORMULA'); // every tab, formulas as written
fs.writeFileSync(`backups/sheet-before-migration-${TODAY}.json`, JSON.stringify({ backup_copy_name: env('BACKUP_COPY_NAME'), taken: new Date().toISOString(), values: formulasNow }));
if (requests.length) await api.batch(requests);
for (const [tab, cols] of Object.entries(NEW_TABS)) if (!(tab in sheetId)) await api.update([{ range: `'${tab}'!A1`, values: [cols] }]);
if (writes.length) await api.update(writes);
if (formulas.length) await api.updateFormulas(formulas);
if (fieldRows.length) await api.append('Fields', fieldRows);
if (logValues.length) await api.append('Change_Log', logValues);
console.log(`Done. Local backup of all tabs: backups/sheet-before-migration-${TODAY}.json (dated Drive copy: "${env('BACKUP_COPY_NAME')}").`);
