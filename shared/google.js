// Google service-account auth and a minimal Sheets API client.
// Runs unchanged in Node 20+ and in Cloudflare Workers (WebCrypto + fetch). No dependencies.
// Error messages never include response bodies, so row contents cannot leak into public build logs.

const enc = new TextEncoder();
const b64url = bytes => {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const pemToDer = pem => {
  const raw = atob(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out.buffer;
};

export const SCOPE_READ = 'https://www.googleapis.com/auth/spreadsheets.readonly';
export const SCOPE_WRITE = 'https://www.googleapis.com/auth/spreadsheets';

export async function accessToken(sa, scope, tokenUrl = 'https://oauth2.googleapis.com/token') {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const body = b64url(enc.encode(JSON.stringify({ iss: sa.client_email, scope, aud: tokenUrl, iat: now, exp: now + 3600 })));
  const key = await crypto.subtle.importKey('pkcs8', pemToDer(sa.private_key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = b64url(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(`${head}.${body}`)));
  const r = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${head}.${body}.${sig}`,
  });
  if (!r.ok) throw new Error(`Google token request failed: HTTP ${r.status}`);
  return (await r.json()).access_token;
}

// Serial day number (Sheets/Excel epoch 1899-12-30) to YYYY-MM-DD.
const serialToIso = n => new Date(Date.UTC(1899, 11, 30) + Math.round(n * 86400000)).toISOString().slice(0, 10);

function cellValue(c) {
  const v = c && c.effectiveValue;
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('boolValue' in v) return v.boolValue;
  if ('numberValue' in v) {
    const t = c.effectiveFormat && c.effectiveFormat.numberFormat && c.effectiveFormat.numberFormat.type;
    return t === 'DATE' || t === 'DATE_TIME' ? serialToIso(v.numberValue) : v.numberValue;
  }
  return null; // formula errors are treated as empty
}

export function sheetsClient({ sa, scope, spreadsheetId, base = 'https://sheets.googleapis.com', tokenUrl }) {
  let tok = null, exp = 0;
  async function call(method, path, body) {
    if (!tok || Date.now() > exp) { tok = await accessToken(sa, scope, tokenUrl); exp = Date.now() + 50 * 60000; }
    const r = await fetch(`${base}/v4/spreadsheets/${spreadsheetId}${path}`, {
      method,
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) throw new Error(`Sheets API ${method} ${path.split('?')[0] || '/'} failed: HTTP ${r.status}`);
    return r.json();
  }
  // A bare tab name is quoted; a range such as "'Sources'!B2:B" is passed through.
  const q = tabs => tabs.map(t => 'ranges=' + encodeURIComponent(t.includes('!') ? t : `'${t}'`)).join('&');
  return {
    // Typed read of whole tabs. Returns { tabName: [[cell, ...], ...] } with dates as YYYY-MM-DD.
    async grid(tabs) {
      const fields = 'sheets(properties(title),data(rowData(values(effectiveValue,effectiveFormat/numberFormat/type))))';
      const j = await call('GET', `?${q(tabs)}&includeGridData=true&fields=${encodeURIComponent(fields)}`);
      const out = {};
      for (const s of j.sheets || []) out[s.properties.title] = ((s.data && s.data[0] && s.data[0].rowData) || []).map(r => (r.values || []).map(cellValue));
      return out;
    },
    // Untyped read, used by the Worker for small lookups. render = 'FORMULA' returns formulas instead of results.
    async values(tabs, render = 'UNFORMATTED_VALUE') {
      const j = await call('GET', `/values:batchGet?${q(tabs)}&valueRenderOption=${render}&dateTimeRenderOption=FORMATTED_STRING`);
      const out = {};
      tabs.forEach((t, i) => { out[t] = (j.valueRanges[i] && j.valueRanges[i].values) || []; });
      return out;
    },
    // RAW input only: text is stored literally and never evaluated as a formula.
    append: (tab, rows) => call('POST', `/values/${encodeURIComponent(`'${tab}'!A1`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: rows }),
    update: data => call('POST', '/values:batchUpdate', { valueInputOption: 'RAW', data }),
    updateFormulas: data => call('POST', '/values:batchUpdate', { valueInputOption: 'USER_ENTERED', data }),
    batch: requests => call('POST', ':batchUpdate', { requests }),
    meta: () => call('GET', '?fields=' + encodeURIComponent('properties(title),sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))')),
  };
}

// Rows (header first) to objects. Rows whose first cell is empty are skipped, as in the original export.
export function toObjects(rows) {
  if (!rows || !rows.length) return [];
  const head = rows[0].map(h => String(h ?? ''));
  const out = [];
  rows.slice(1).forEach((r, i) => {
    if (r[0] === null || r[0] === undefined || r[0] === '') return;
    const o = { _row: i + 2 };
    head.forEach((h, c) => { if (h) o[h] = r[c] === undefined ? null : r[c]; });
    out.push(o);
  });
  return out;
}

export const colLetter = n => { let s = ''; for (n++; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s; return s; };
