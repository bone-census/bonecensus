// Local harness: site (dist/) and the inbox Worker on one port, backed by the mock Sheet.
// Uses Cloudflare's public Turnstile test keys (always pass), so a real browser can submit the real form.
//   node worker/test/dev.mjs <xlsx> [port]      then open http://localhost:<port>/
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { startMock } from './mock-google.mjs';
import worker from '../src/index.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SITE = path.join(REPO, 'site');
const XLSX = path.resolve(process.argv[2] || path.join(os.homedir(), 'bc/Bone_Ledger/Bone_Ledger_Master.xlsx'));
const PORT = Number(process.argv[3] || 8790);
const ORIGIN = process.env.PUBLIC_ORIGIN || `http://localhost:${PORT}`;
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const SA = JSON.stringify({ client_email: 'dev@example.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
const exec = (cmd, args, cwd, env) => new Promise(res => { const c = spawn(cmd, args, { cwd, env, stdio: 'inherit' }); c.on('close', res); });

const mock = await startMock({ xlsx: XLSX });
const M = mock.url;
const kv = new Map();
const env = {
  SHEET_ID: 'dev', GOOGLE_SA_WRITE: SA, SHEETS_BASE: M, GOOGLE_TOKEN_URL: M + '/token',
  TURNSTILE_SECRET: '1x0000000000000000000000000000000AA',   // Cloudflare test secret: real siteverify, always passes
  SUPABASE_URL: M, SUPABASE_SERVICE_KEY: 'sb_secret_dev', RESEND_API_KEY: 're_dev', RESEND_BASE: M, MAIL_FROM: 'dev@example.org', EDITOR_EMAIL: 'editor@example.org',
  GITHUB_TOKEN: 'dev', GITHUB_REPO: 'owner/bonecensus', GITHUB_API: M, ALLOWED_ORIGINS: ORIGIN, NOTIFY_CONTRIBUTORS: 'true', IP_SALT: 'dev',
  RL: { get: async k => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } },
};
const shellEnv = { ...process.env, SHEET_ID: 'dev', SHEETS_BASE: M, GOOGLE_TOKEN_URL: M + '/token', GOOGLE_SA_READ: SA, GOOGLE_SA_WRITE: SA };
await exec('node', ['tools/sheet_migrate.mjs', '--apply'], REPO, { ...shellEnv, BACKUP_COPY_NAME: 'dev copy' });
await exec('node', ['tools/export_sheet.mjs', 'data'], SITE, shellEnv);
await exec('node', ['build.mjs'], SITE, { ...shellEnv, REQUIRE_DASHBOARD: '1', API_URL: ORIGIN + '/api', TURNSTILE_SITEKEY: '1x00000000000000000000AA' });

const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.csv': 'text/csv', '.txt': 'text/plain' };
http.createServer(async (req, res) => {
  const u = new URL(req.url, ORIGIN);
  if (u.pathname.startsWith('/api/')) {
    let body = ''; for await (const c of req) body += c;
    const headers = new Headers(Object.entries(req.headers).filter(([, v]) => typeof v === 'string'));
    headers.set('origin', req.headers.origin || ORIGIN);
    const r = await worker.fetch(new Request(ORIGIN + u.pathname.slice(4), { method: req.method, headers, body: ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? undefined : body }), env, { waitUntil: () => {} });
    res.writeHead(r.status, Object.fromEntries(r.headers)); return res.end(Buffer.from(await r.arrayBuffer()));
  }
  if (u.pathname === '/_claims') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ claims: mock.state.tabs.Claims, contacts: mock.log.contacts, emails: mock.log.emails.length })); }
  let f = path.join(SITE, 'dist', decodeURIComponent(u.pathname));
  if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html');
  if (!f.startsWith(path.join(SITE, 'dist')) || !fs.existsSync(f)) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(res);
}).listen(PORT, () => console.log(`dev harness on ${ORIGIN}`));
