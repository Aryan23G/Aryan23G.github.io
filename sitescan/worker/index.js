// Cloudflare Worker: the SiteScan API.
//   GET /scan?url=example.com  ->  JSON report
//
// Environment (wrangler.toml [vars]):
//   ALLOWED_ORIGINS  comma-separated origins allowed to call the API from a browser
//   ALLOW_PRIVATE    "true" only for local development
// Optional binding: RATE_LIMITER (Workers rate limiting API).

import { scan } from '../src/scan.js';
import { ScanError } from '../src/guard.js';

function corsHeaders(request, env) {
  const allowed = (env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean);
  const origin = request.headers.get('Origin');
  const headers = { Vary: 'Origin' };
  if (allowed.includes('*')) headers['Access-Control-Allow-Origin'] = '*';
  else if (origin && allowed.includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
  headers['Access-Control-Allow-Methods'] = 'GET, OPTIONS';
  headers['Access-Control-Allow-Headers'] = 'Content-Type';
  headers['Access-Control-Max-Age'] = '86400';
  return headers;
}

function json(body, status, extra) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extra,
    },
  });
}

export default {
  async fetch(request, env = {}) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const { pathname, searchParams } = new URL(request.url);
    const path = pathname.replace(/^\/api/, '');
    if (path === '/' || path === '/health') return json({ ok: true, service: 'sitescan' }, 200, cors);
    if (path !== '/scan') return json({ error: 'Not found' }, 404, cors);
    if (request.method !== 'GET') return json({ error: 'Use GET' }, 405, cors);

    if (env.RATE_LIMITER) {
      const key = request.headers.get('CF-Connecting-IP') || 'anon';
      const { success } = await env.RATE_LIMITER.limit({ key });
      if (!success) return json({ error: 'Too many scans. Wait a minute and try again.' }, 429, cors);
    }

    try {
      const report = await scan(searchParams.get('url') || '', { allowPrivate: env.ALLOW_PRIVATE === 'true' });
      return json(report, 200, cors);
    } catch (err) {
      if (err instanceof ScanError) return json({ error: err.message }, err.status, cors);
      console.error(err);
      return json({ error: 'The scan failed unexpectedly. Try again.' }, 500, cors);
    }
  },
};
