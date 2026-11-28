// Local development: serves the frontend and runs the Worker handler under Node.
//   node dev-server.mjs            -> http://localhost:8787
//   ALLOW_PRIVATE=true node dev-server.mjs   (lets you scan localhost test pages)
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from './worker/index.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const port = Number(process.env.PORT || 8787);
const env = { ALLOWED_ORIGINS: '*', ALLOW_PRIVATE: process.env.ALLOW_PRIVATE || 'false' };
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };

createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  if (url.pathname.startsWith('/api/')) {
    const response = await worker.fetch(new Request(url, { method: req.method, headers: req.headers }), env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
    return;
  }
  const rel = normalize(url.pathname === '/' ? '/index.html' : url.pathname).replace(/^(\.\.[/\\])+/, '');
  if (/^[/\\]?(worker|test|node_modules|src)[/\\]/.test(rel) && !rel.includes('index.html')) {
    res.writeHead(404).end();
    return;
  }
  try {
    const body = await readFile(join(root, rel));
    res.writeHead(200, { 'Content-Type': types[extname(rel)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end('Not found');
  }
}).listen(port, () => console.log(`SiteScan dev server on http://localhost:${port}`));
