#!/usr/bin/env python3
"""Test helper for the mock Google Sheets server.
  wb.py load  <in.xlsx> <state.json>      workbook -> state (formulas kept as {"f": "=..."})
  wb.py calc  <state.json> <values.json>  state -> xlsx -> LibreOffice recalculation -> calculated values
  wb.py save  <state.json> <out.xlsx>     state -> xlsx (no recalculation)"""
import json, sys, os, subprocess, tempfile, datetime, openpyxl

def cell_in(v):
    if isinstance(v, str) and v.startswith('='): return {'f': v}
    if isinstance(v, (datetime.date, datetime.datetime)): return v.isoformat()[:10]
    return v

def load(src, dst):
    wb = openpyxl.load_workbook(src)
    st = {'order': wb.sheetnames, 'tabs': {}}
    for ws in wb.worksheets:
        rows = [[cell_in(c) for c in r] for r in ws.iter_rows(values_only=True)]
        while rows and all(c in (None, '') for c in rows[-1]): rows.pop()
        st['tabs'][ws.title] = [trim(r) for r in rows]
    json.dump(st, open(dst, 'w'))

def trim(r):
    r = list(r)
    while r and r[-1] in (None, ''): r.pop()
    return r

def save(st, out):
    wb = openpyxl.Workbook(); wb.remove(wb.active)
    for name in st['order']:
        ws = wb.create_sheet(name)
        for i, r in enumerate(st['tabs'].get(name, []), 1):
            for j, v in enumerate(r, 1):
                if v is None or v == '': continue
                c = ws.cell(i, j)
                if isinstance(v, dict): c.value = v['f']
                else:
                    c.value = v
                    if isinstance(v, str): c.data_type = 's'   # RAW text, never a formula
    wb.save(out)

def calc(src, dst):
    st = json.load(open(src))
    tmp = tempfile.mkdtemp(); a = os.path.join(tmp, 'in.xlsx'); save(st, a)
    od = os.path.join(tmp, 'out'); os.makedirs(od)
    subprocess.run(['soffice', '--headless', '--calc', '--convert-to', 'xlsx:Calc MS Excel 2007 XML', '--outdir', od, a], capture_output=True, check=True)
    wb = openpyxl.load_workbook(os.path.join(od, 'in.xlsx'), data_only=True)
    out = {}
    for name in st['order']:
        rows = [[cell_in(c) for c in r] for r in wb[name].iter_rows(values_only=True)] if name in wb.sheetnames else []
        out[name] = [trim(r) for r in rows]
    json.dump(out, open(dst, 'w'))

if __name__ == '__main__':
    cmd = sys.argv[1]
    if cmd == 'load': load(sys.argv[2], sys.argv[3])
    elif cmd == 'calc': calc(sys.argv[2], sys.argv[3])
    elif cmd == 'save': save(json.load(open(sys.argv[2])), sys.argv[3])
