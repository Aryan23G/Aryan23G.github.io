// Performs the network part of a scan: fetches the page (following redirects
// by hand so every hop is checked), the http:// variant and security.txt,
// then hands the observations to analyze().
//
// Passive only: the requests are the same ones a browser makes when someone
// visits the page. No paths are guessed, no payloads are sent.

import { analyze } from './analyze.js';
import { ScanError, assertAllowedTarget, normalizeInput } from './guard.js';

const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 1_500_000;
export const PROBE_ORIGIN = 'https://sitescan-probe.example';
const USER_AGENT = 'Mozilla/5.0 (compatible; SiteScan/1.0; passive security check)';

async function readLimited(response, limit) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (size < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  reader.cancel().catch(() => {});
  const buf = new Uint8Array(Math.min(size, limit));
  let off = 0;
  for (const c of chunks) {
    const part = c.subarray(0, buf.length - off);
    buf.set(part, off);
    off += part.length;
    if (off >= buf.length) break;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(buf);
}

async function fetchFollowing(start, opts, extraHeaders = {}) {
  let url = start;
  const chain = [];
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    assertAllowedTarget(url, opts);
    let res;
    try {
      res = await opts.fetchImpl(url.href, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', ...extraHeaders },
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
    } catch (err) {
      const reason = err?.name === 'TimeoutError' ? 'the site took too long to respond' : 'the site could not be reached (DNS, TLS certificate or connection error)';
      throw new ScanError(`Could not load ${url.host}: ${reason}.`, 502);
    }
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      res.body?.cancel().catch(() => {});
      const next = new URL(location, url);
      chain.push({ url: url.href, status: res.status });
      url = next;
      continue;
    }
    return { url, res, chain };
  }
  throw new ScanError('The site redirected too many times.', 502);
}

function headersToObject(h) {
  const out = {};
  h.forEach((value, name) => {
    if (name !== 'set-cookie') out[name.toLowerCase()] = value;
  });
  return out;
}

async function checkHttpUpgrade(host, opts) {
  try {
    const { url, res } = await fetchFollowing(new URL(`http://${host}/`), { ...opts, timeoutMs: Math.min(opts.timeoutMs, 6000) });
    res.body?.cancel().catch(() => {});
    return url.protocol === 'https:';
  } catch {
    return null; // port 80 closed or unreachable: unknown, not a failure
  }
}

async function checkSecurityTxt(origin, opts) {
  try {
    const { res } = await fetchFollowing(new URL('/.well-known/security.txt', origin), { ...opts, timeoutMs: Math.min(opts.timeoutMs, 6000) });
    if (res.status !== 200) {
      res.body?.cancel().catch(() => {});
      return false;
    }
    const text = await readLimited(res, 32_000);
    return /^\s*contact\s*:/im.test(text) && !/<html/i.test(text);
  } catch {
    return false;
  }
}

/**
 * @param {string} input  what the user typed
 * @param {{ fetchImpl?: typeof fetch, allowPrivate?: boolean, timeoutMs?: number }} [options]
 */
export async function scan(input, options = {}) {
  const opts = { fetchImpl: options.fetchImpl || fetch, allowPrivate: !!options.allowPrivate, timeoutMs: options.timeoutMs || 10000 };
  const target = normalizeInput(input);
  assertAllowedTarget(target, opts);
  const started = Date.now();

  const { url: finalUrl, res, chain } = await fetchFollowing(target, opts, { Origin: PROBE_ORIGIN });
  const contentType = res.headers.get('content-type') || '';
  const isHtml = /html|xml/i.test(contentType) || !contentType;
  const html = isHtml ? await readLimited(res, MAX_BODY_BYTES) : (res.body?.cancel().catch(() => {}), '');
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];

  const [httpUpgrade, securityTxt] = await Promise.all([
    finalUrl.protocol === 'https:' ? checkHttpUpgrade(finalUrl.host, opts) : Promise.resolve(null),
    checkSecurityTxt(finalUrl.origin, opts),
  ]);

  const result = analyze({
    finalUrl: finalUrl.href,
    headers: headersToObject(res.headers),
    cookies,
    html,
    httpUpgrade,
    securityTxt,
    probeOrigin: PROBE_ORIGIN,
  });

  const warning =
    res.status >= 400
      ? `The site answered with HTTP ${res.status}, so this report describes its error page, which can differ from the real site. If it blocks automated visitors, results may be incomplete.`
      : null;

  return {
    target: target.href,
    finalUrl: finalUrl.href,
    status: res.status,
    warning,
    redirects: chain,
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    ...result,
  };
}
