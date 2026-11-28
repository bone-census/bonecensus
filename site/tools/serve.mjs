// Local preview of dist/: node tools/serve.mjs [port]
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist'), port = +process.argv[2] || 4173;
const T = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.csv': 'text/csv', '.txt': 'text/plain' };
createServer(async (q, s) => {
  let p = decodeURIComponent(q.url.split('?')[0]); if (p.includes('..')) { s.writeHead(400); return s.end(); }
  if (p.endsWith('/')) p += 'index.html';
  try { const b = await readFile(join(root, p)); s.writeHead(200, { 'content-type': T[extname(p)] || 'application/octet-stream' }); s.end(b); }
  catch { s.writeHead(404); s.end('Not found'); }
}).listen(port, () => console.log('http://localhost:' + port));
