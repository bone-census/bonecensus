#!/usr/bin/env python3
"""Write data/*.json from a workbook copy of the Sheet, in the same shape as tools/export_sheet.mjs.
Only rows with publish = TRUE and only columns marked public in the Fields tab are written.

    python3 tools/export_snapshot.py ../Bone_Ledger_Master.xlsx data

The Dashboard check needs calculated formula values. Workbooks saved by Google Sheets or Excel carry them;
generated workbooks may not, in which case LibreOffice (soffice) recalculates a temporary copy."""
import json, sys, os, datetime, shutil, subprocess, tempfile, openpyxl
src = sys.argv[1]; out = sys.argv[2]
os.makedirs(out, exist_ok=True)
wb = openpyxl.load_workbook(src, read_only=True)
T = {ws.title: list(ws.iter_rows(values_only=True)) for ws in wb.worksheets}
def rows(t):
    if not T.get(t): return []
    h = T[t][0]
    return [dict(zip(h, r)) for r in T[t][1:] if r and r[0] not in (None, '')]
def fmt(v):
    if isinstance(v, (datetime.date, datetime.datetime)): return v.isoformat()[:10]
    if isinstance(v, float) and v.is_integer(): return int(v)
    return v
def iso10(v):
    v = fmt(v)
    return v[:10] if isinstance(v, str) and len(v) > 10 and v[10] == 'T' else v
def dump(tab, data):
    with open(os.path.join(out, tab + '.json'), 'w') as fh: json.dump({'rows': data}, fh, ensure_ascii=False)
public = {}
for f in rows('Fields'):
    if str(f['public']).upper() == 'TRUE': public.setdefault(f['tab'], []).append(f['column'])
cfg = {r['key']: r['value'] for r in rows('Config')}
feed_tabs = [t.strip() for t in str(cfg.get('feed_tabs') or '').split(',') if t.strip()]
def empty(v): return v is None or v == ''
def record_key(v): return str(v).lower() if isinstance(v, bool) else str(fmt(v))
# Count all IDs, including unpublished duplicates. History cannot choose a match.
targets = {}
for tab in feed_tabs:
    header = T[tab][0] if T.get(tab) else ()
    ids = {}
    if header and not empty(header[0]):
        for r in rows(tab):
            if empty(r.get(header[0])): continue
            key = record_key(r[header[0]])
            count = ids.get(key, (0, False))[0] + 1
            ids[key] = (count, str(r.get('publish')).upper() == 'TRUE')
    targets[tab] = (header, ids)
def public_target(r):
    target = targets.get(r.get('tab'))
    if target is None or empty(r.get('record_id')) or empty(r.get('field')): return False
    header, ids = target
    return (ids.get(record_key(r['record_id'])) == (1, True)
            and r['field'] in header and r['field'] in public.get(r['tab'], []))
def public_link(r):
    return (r.get('kind') == 'link_drop' and not empty(r.get('reviewed_at'))
            and all(empty(r.get(k)) for k in ('tab', 'field', 'old_value', 'record_id')))
counts = {}
for tab in feed_tabs:
    if tab == 'Wanted':
        data = [{k: fmt(r[k]) for k in ('wanted_id', 'kind', 'tab', 'record_id', 'question', 'opened')} for r in rows(tab) if r['status'] == 'open']
    else:
        data = [{k: fmt(r[k]) for k in public.get(tab, []) if r.get(k) not in (None, '')} for r in rows(tab) if str(r.get('publish')).upper() == 'TRUE']
    counts[tab] = len(data)
    dump(tab, data)
ch = [{k: fmt(r.get(k)) for k in ('change_id', 'timestamp', 'tab', 'record_id', 'field', 'old_value', 'new_value', 'reason', 'source_url', 'proposed_by', 'confidence')} for r in rows('Change_Log') if public_target(r)][::-1]
dump('Changes', ch)
claims = [{'claim_id': r.get('claim_id'), 'received_at': iso10(r.get('received_at')), 'tab': r.get('tab'), 'record_id': r.get('record_id'), 'field': r.get('field'),
           'old_value': fmt(r.get('old_value')), 'new_value': fmt(r.get('new_value')), 'kind': r.get('kind'), 'source_url': r.get('source_url'),
           'by': r.get('contributor_display') or 'Anonymous', 'interest_type': r.get('interest_type'), 'status': r.get('status'),
           'merged_confidence': r.get('merged_confidence'), 'decision_reason': r.get('decision_reason'), 'reviewed_at': iso10(r.get('reviewed_at'))}
          for r in rows('Claims') if r.get('visibility') == 'public' and r.get('status') in ('proposed', 'merged', 'rejected', 'disputed')
          and (public_link(r) if r.get('kind') == 'link_drop' else public_target(r))]
dump('Claims', claims)

def calculated():
    v = openpyxl.load_workbook(src, read_only=True, data_only=True)
    if v['Dashboard'].cell(2, 2).value is not None: return v
    if not shutil.which('soffice'): return None
    tmp = tempfile.mkdtemp()
    subprocess.run(['soffice', '--headless', '--convert-to', 'xlsx:Calc MS Excel 2007 XML', '--outdir', tmp, src], capture_output=True)
    p = os.path.join(tmp, os.path.basename(src))
    return openpyxl.load_workbook(p, read_only=True, data_only=True) if os.path.exists(p) else None
cv = calculated()
dash, checks = {}, []
if cv:
    D = list(cv['Dashboard'].iter_rows(values_only=True))
    pc = next((i for i, h in enumerate(D[0]) if h and str(h).lower().startswith('published')), None)
    for r in D[1:]:
        if r[0] not in (None, ''): dash[str(r[0]).strip()] = fmt(r[pc]) if pc is not None and pc < len(r) else None
    checks = [{'check': r[0], 'severity': r[1], 'count': int(r[2] or 0)} for r in list(cv['Checks'].iter_rows(values_only=True))[1:] if r[0]]
with open(os.path.join(out, '_dashboard.json'), 'w') as fh: json.dump({'dashboard': dash, 'checks': checks}, fh, ensure_ascii=False)
print('Exported published rows:', json.dumps(counts), '| changes', len(ch), '| public claims', len(claims), '| dashboard', 'calculated' if cv else 'not available')
