import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, parseCsp, extractTags } from '../src/analyze.js';
import { assertAllowedTarget, normalizeInput, ScanError } from '../src/guard.js';
import { scan } from '../src/scan.js';
import worker from '../worker/index.js';

const ids = (r, sev) => r.findings.filter((f) => !sev || f.severity === sev).map((f) => f.id);
const find = (r, id) => r.findings.find((f) => f.id === id);

const GOOD_HEADERS = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'content-security-policy': "default-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=()',
};

// ---------- analyze ----------

test('well-configured site gets an A with no issues', () => {
  const r = analyze({ finalUrl: 'https://good.example/', headers: GOOD_HEADERS, html: '<p>hi</p>', httpUpgrade: true, securityTxt: true });
  assert.equal(r.grade, 'A');
  assert.equal(r.score, 100);
  assert.deepEqual(ids(r).filter((id) => find(r, id).severity !== 'pass'), []);
});

test('bare http site with nothing set fails', () => {
  const r = analyze({ finalUrl: 'http://bad.example/', headers: {}, html: '' });
  assert.equal(find(r, 'https').severity, 'high');
  assert.equal(r.grade, 'F');
  assert.ok(!find(r, 'hsts'), 'HSTS is not judged on plain http');
});

test('flags missing HSTS, CSP, framing, and http not upgrading', () => {
  const r = analyze({ finalUrl: 'https://x.example/', headers: {}, html: '', httpUpgrade: false });
  for (const id of ['hsts', 'csp', 'framing', 'http-redirect']) assert.equal(find(r, id).severity, 'medium', id);
});

test('short HSTS max-age is low severity', () => {
  const r = analyze({ finalUrl: 'https://x.example/', headers: { 'strict-transport-security': 'max-age=300' } });
  assert.equal(find(r, 'hsts').severity, 'low');
});

test('weak CSP directives are reported; nonces neutralise unsafe-inline', () => {
  const weak = analyze({ finalUrl: 'https://x.example/', headers: { 'content-security-policy': "script-src 'self' 'unsafe-inline' 'unsafe-eval' https:" } });
  const titles = weak.findings.filter((f) => f.category === 'Content Security Policy').map((f) => f.title).join('|');
  assert.match(titles, /unsafe-inline/);
  assert.match(titles, /unsafe-eval/);
  assert.match(titles, /too broad/);
  assert.match(titles, /object-src/);

  const nonce = analyze({ finalUrl: 'https://x.example/', headers: { 'content-security-policy': "script-src 'nonce-abc' 'unsafe-inline'; object-src 'none'; base-uri 'none'" } });
  assert.equal(find(nonce, 'csp').severity, 'pass');
});

test('meta-tag CSP counts (static hosts like GitHub Pages)', () => {
  const html = `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; object-src 'none'; base-uri 'self'">`;
  const r = analyze({ finalUrl: 'https://x.example/', headers: {}, html });
  assert.equal(find(r, 'csp').severity, 'pass');
  assert.equal(find(r, 'framing').severity, 'medium', 'frame-ancestors in meta is ignored by browsers');
});

test('report-only CSP is low', () => {
  const r = analyze({ finalUrl: 'https://x.example/', headers: { 'content-security-policy-report-only': "default-src 'self'" } });
  assert.equal(find(r, 'csp').severity, 'low');
});

test('version disclosure and credentialed CORS', () => {
  const r = analyze({
    finalUrl: 'https://x.example/',
    headers: { server: 'Apache/2.4.29 (Ubuntu)', 'x-powered-by': 'PHP/7.2', 'access-control-allow-origin': 'https://probe.example', 'access-control-allow-credentials': 'true' },
    probeOrigin: 'https://probe.example',
  });
  assert.equal(find(r, 'disclosure').items.length, 2);
  assert.equal(find(r, 'cors').severity, 'high');
});

test('plain "Server: nginx" is not a version leak', () => {
  const r = analyze({ finalUrl: 'https://x.example/', headers: { server: 'nginx' } });
  assert.ok(!find(r, 'disclosure'));
});

test('cookie flags', () => {
  const r = analyze({
    finalUrl: 'https://x.example/', headers: {},
    cookies: ['session=abc; Path=/', 'pref=1; Secure; HttpOnly; SameSite=Lax'],
  });
  assert.deepEqual(find(r, 'cookie-secure').items, ['session']);
  assert.deepEqual(find(r, 'cookie-httponly').items, ['session']);
  assert.deepEqual(find(r, 'cookie-samesite').items, ['session']);
});

test('page content: mixed content, http forms, SRI, outdated libs, noopener', () => {
  const html = `
    <script src="http://cdn.example/a.js"></script>
    <img src="http://img.example/x.png">
    <form action="http://x.example/login"></form>
    <script src="https://code.jquery.com/jquery-1.12.4.min.js"></script>
    <script src="https://cdn.ok.example/lib.js" integrity="sha384-abc" crossorigin></script>
    <script src="/local.js"></script>
    <a href="https://y.example" target="_blank">y</a>
    <!-- <script src="http://commented.example/x.js"></script> -->`;
  const r = analyze({ finalUrl: 'https://x.example/', headers: {}, html });
  assert.equal(find(r, 'mixed-active').severity, 'high');
  assert.equal(find(r, 'mixed-active').items.length, 1, 'commented-out tags are ignored');
  assert.equal(find(r, 'mixed-passive').severity, 'low');
  assert.equal(find(r, 'form-http').severity, 'high');
  const sri = find(r, 'sri').items;
  assert.equal(sri.length, 2);
  assert.ok(sri.some((s) => s.includes('jquery')));
  assert.ok(!sri.some((s) => s.includes('lib.js') || s.includes('local.js')));
  assert.match(find(r, 'outdated-libs').items[0], /jQuery 1\.12\.4/);
  assert.equal(find(r, 'noopener').severity, 'info');
});

test('modern jQuery is not flagged', () => {
  const r = analyze({ finalUrl: 'https://x.example/', headers: {}, html: '<script src="https://code.jquery.com/jquery-3.7.1.min.js"></script>' });
  assert.ok(!find(r, 'outdated-libs'));
});

test('secrets are detected and masked', () => {
  const key = 'AKIA' + 'ABCDEFGHIJKLMNOP';
  const ant = 'sk-ant-' + 'api03-' + 'x'.repeat(40);
  const r = analyze({ finalUrl: 'https://x.example/', headers: {}, html: `<script>const k="${key}"; const a="${ant}"</script>` });
  const f = find(r, 'secrets');
  assert.equal(f.severity, 'high');
  assert.equal(f.items.length, 2, 'the Anthropic key is not also counted as an OpenAI key');
  assert.ok(f.items.every((i) => !i.includes(key) && !i.includes(ant)), 'full key never appears in the report');
});

test('Google browser key alone is low', () => {
  const r = analyze({ finalUrl: 'https://x.example/', headers: {}, html: `"AIza${'b'.repeat(35)}"` });
  assert.equal(find(r, 'secrets').severity, 'low');
});

test('parsers', () => {
  assert.deepEqual(parseCsp("default-src 'self'; script-src a b;;"), { 'default-src': ["'self'"], 'script-src': ['a', 'b'] });
  const tags = extractTags(`<a href='x' target=_blank rel="noopener">`, ['a']);
  assert.deepEqual(tags[0].attrs, { href: 'x', target: '_blank', rel: 'noopener' });
});

// ---------- guard ----------

test('normalizeInput adds https and rejects junk', () => {
  assert.equal(normalizeInput(' example.com/path ').href, 'https://example.com/path');
  assert.throws(() => normalizeInput(''), ScanError);
  assert.throws(() => normalizeInput('http://exa mple.com'), ScanError);
});

test('SSRF guard blocks internal targets', () => {
  const blocked = [
    'http://localhost/', 'http://127.0.0.1/', 'http://0x7f000001/', 'http://10.0.0.5/', 'http://192.168.1.1/',
    'http://172.20.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'http://intranet/',
    'http://printer.local/', 'https://example.com:8443/', 'ftp://example.com/', 'file:///etc/passwd',
    'https://user:pw@example.com/', 'http://100.100.1.1/',
  ];
  for (const u of blocked) assert.throws(() => assertAllowedTarget(new URL(u)), ScanError, u);
  for (const u of ['https://example.com/', 'http://8.8.8.8/', 'https://sub.example.co.uk:443/']) {
    assert.doesNotThrow(() => assertAllowedTarget(new URL(u)), u);
  }
});

// ---------- scan with a fake network ----------

function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const route = routes[url];
    if (!route) throw new TypeError('fetch failed');
    return new Response(route.body ?? '', { status: route.status ?? 200, headers: route.headers ?? {} });
  };
  fn.calls = calls;
  return fn;
}

test('scan follows redirects, checks http upgrade and security.txt', async () => {
  const f = fakeFetch({
    'https://site.example/': { status: 301, headers: { location: 'https://www.site.example/' } },
    'https://www.site.example/': { headers: { ...GOOD_HEADERS, 'content-type': 'text/html', 'set-cookie': 'sid=1; Secure; HttpOnly; SameSite=Lax' }, body: '<p>ok</p>' },
    'http://www.site.example/': { status: 301, headers: { location: 'https://www.site.example/' } },
    'https://www.site.example/.well-known/security.txt': { headers: { 'content-type': 'text/plain' }, body: 'Contact: mailto:sec@site.example\n' },
  });
  const r = await scan('site.example', { fetchImpl: f });
  assert.equal(r.finalUrl, 'https://www.site.example/');
  assert.equal(r.redirects.length, 1);
  assert.equal(find(r, 'http-redirect').severity, 'pass');
  assert.equal(find(r, 'security-txt').severity, 'pass');
  assert.equal(find(r, 'cookies').severity, 'pass');
  assert.equal(r.grade, 'A');
  assert.ok(f.calls.every((c) => c.init.redirect === 'manual'));
});

test('scan warns when the site returns an error page', async () => {
  const f = fakeFetch({ 'https://blocked.example/': { status: 403, headers: { 'content-type': 'text/html' }, body: 'denied' } });
  const r = await scan('blocked.example', { fetchImpl: f });
  assert.match(r.warning, /HTTP 403/);
  const ok = await scan('https://www.site.example/', { fetchImpl: fakeFetch({ 'https://www.site.example/': { body: 'ok' } }) });
  assert.equal(ok.warning, null);
});

test('scan refuses a redirect into the internal network', async () => {
  const f = fakeFetch({ 'https://evil.example/': { status: 302, headers: { location: 'http://169.254.169.254/' } } });
  await assert.rejects(scan('https://evil.example/', { fetchImpl: f }), /Private and internal/);
  assert.equal(f.calls.length, 1, 'the internal address is never requested');
});

test('scan reports unreachable sites cleanly', async () => {
  await assert.rejects(scan('https://down.example/', { fetchImpl: fakeFetch({}) }), (e) => e instanceof ScanError && e.status === 502);
});

// ---------- worker ----------

test('worker: CORS allow-list, validation and errors', async () => {
  const env = { ALLOWED_ORIGINS: 'https://aryan23g.github.io' };
  const pre = await worker.fetch(new Request('https://api.example/scan', { method: 'OPTIONS', headers: { Origin: 'https://aryan23g.github.io' } }), env);
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), 'https://aryan23g.github.io');

  const other = await worker.fetch(new Request('https://api.example/scan', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }), env);
  assert.equal(other.headers.get('access-control-allow-origin'), null);

  const bad = await worker.fetch(new Request('https://api.example/scan?url=http://localhost/'), env);
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /Private/);

  assert.equal((await worker.fetch(new Request('https://api.example/nope'), env)).status, 404);
});

test('worker: rate limiter is honoured', async () => {
  const env = { RATE_LIMITER: { limit: async () => ({ success: false }) } };
  const res = await worker.fetch(new Request('https://api.example/scan?url=example.com'), env);
  assert.equal(res.status, 429);
});
