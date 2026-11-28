// Pure analysis: takes what the scanner observed and returns findings.
// No network access here, so every rule is unit-testable.
//
// Each finding: { id, category, severity, title, detail, fix?, items? }
// severity: 'high' | 'medium' | 'low' | 'info' | 'pass'

const PENALTY = { high: 20, medium: 10, low: 4, info: 0, pass: 0 };
const SIX_MONTHS = 15552000;

// ---------- small helpers ----------

function header(headers, name) {
  const v = headers[name.toLowerCase()];
  return v == null ? null : String(v);
}

export function parseCsp(value) {
  const directives = {};
  if (!value) return directives;
  for (const part of value.split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    const name = tokens[0].toLowerCase();
    if (!(name in directives)) directives[name] = tokens.slice(1);
  }
  return directives;
}

// Extract start tags of interest with their attributes. A regex scanner is
// enough for a passive report and works in any runtime (no DOM in Workers).
export function extractTags(html, names) {
  const out = [];
  if (!html) return out;
  const stripped = html.replace(/<!--[\s\S]*?-->/g, '');
  const re = new RegExp(`<(${names.join('|')})\\b([^>]*)>`, 'gi');
  let m;
  while ((m = re.exec(stripped))) {
    const attrs = {};
    const attrRe = /([^\s=\/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    let a;
    while ((a = attrRe.exec(m[2]))) {
      const key = a[1].toLowerCase();
      if (!(key in attrs)) attrs[key] = a[2] ?? a[3] ?? a[4] ?? '';
    }
    out.push({ tag: m[1].toLowerCase(), attrs });
  }
  return out;
}

function resolve(ref, base) {
  try {
    return new URL(ref.trim(), base);
  } catch {
    return null;
  }
}

function shorten(s, n = 120) {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function list(items, n = 8) {
  const shown = items.slice(0, n);
  if (items.length > n) shown.push(`…and ${items.length - n} more`);
  return shown;
}

// ---------- rule groups ----------

function checkTransport(ctx, add) {
  if (ctx.finalUrl.protocol !== 'https:') {
    add({
      id: 'https', category: 'Transport', severity: 'high',
      title: 'Site is not served over HTTPS',
      detail: 'The page loaded over plain HTTP, so anyone on the network can read or change it in transit.',
      fix: 'Get a free certificate (e.g. Let’s Encrypt, or your host’s HTTPS setting) and redirect all HTTP traffic to HTTPS.',
    });
    return;
  }
  add({ id: 'https', category: 'Transport', severity: 'pass', title: 'Served over HTTPS' });

  if (ctx.httpUpgrade === false) {
    add({
      id: 'http-redirect', category: 'Transport', severity: 'medium',
      title: 'HTTP version does not redirect to HTTPS',
      detail: 'Visiting the http:// address does not send people to the secure version.',
      fix: 'Add a permanent (301) redirect from http:// to https:// for every path.',
    });
  } else if (ctx.httpUpgrade === true) {
    add({ id: 'http-redirect', category: 'Transport', severity: 'pass', title: 'HTTP redirects to HTTPS' });
  }

  const hsts = header(ctx.headers, 'strict-transport-security');
  if (!hsts) {
    add({
      id: 'hsts', category: 'Transport', severity: 'medium',
      title: 'Missing Strict-Transport-Security (HSTS)',
      detail: 'Without HSTS a browser can be tricked into loading the HTTP version first (SSL stripping).',
      fix: 'Send: Strict-Transport-Security: max-age=31536000; includeSubDomains',
    });
  } else {
    const age = Number((/max-age\s*=\s*"?(\d+)/i.exec(hsts) || [])[1] || 0);
    if (age < SIX_MONTHS) {
      add({
        id: 'hsts', category: 'Transport', severity: 'low',
        title: 'HSTS max-age is short',
        detail: `max-age is ${age} seconds; at least 6 months (15552000) is recommended.`,
        fix: 'Raise max-age to 31536000 (one year).',
      });
    } else {
      add({ id: 'hsts', category: 'Transport', severity: 'pass', title: 'HSTS enabled', detail: shorten(hsts) });
    }
  }
}

function checkCsp(ctx, add) {
  const headerCsp = header(ctx.headers, 'content-security-policy');
  const metaCsp = ctx.tags
    .filter((t) => t.tag === 'meta' && (t.attrs['http-equiv'] || '').toLowerCase() === 'content-security-policy')
    .map((t) => t.attrs.content || '')
    .join(';');
  const value = [headerCsp, metaCsp].filter(Boolean).join(';');
  ctx.csp = parseCsp(headerCsp || '');

  if (!value) {
    const reportOnly = header(ctx.headers, 'content-security-policy-report-only');
    add({
      id: 'csp', category: 'Content Security Policy', severity: reportOnly ? 'low' : 'medium',
      title: reportOnly ? 'CSP is report-only' : 'No Content Security Policy',
      detail: reportOnly
        ? 'A report-only policy is sent, but browsers do not enforce it.'
        : 'A CSP is the main browser defence against cross-site scripting (XSS): it limits where scripts can load from.',
      fix: "Start with: default-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self' — then add the hosts your site really uses. Static hosts that cannot set headers can use a <meta http-equiv=\"Content-Security-Policy\"> tag.",
    });
    return;
  }

  const d = parseCsp(value);
  const script = d['script-src'] || d['default-src'];
  const problems = [];
  if (!script) {
    problems.push(['medium', 'CSP does not restrict scripts', 'There is no script-src or default-src directive, so scripts can load from anywhere.']);
  } else {
    const hasNonceOrHash = script.some((s) => /^'(nonce-|sha(256|384|512)-)/i.test(s));
    const strictDynamic = script.includes("'strict-dynamic'");
    if (script.includes("'unsafe-inline'") && !hasNonceOrHash) {
      problems.push(['medium', "Scripts allow 'unsafe-inline'", "Inline scripts are allowed, which removes most of CSP’s XSS protection. Use nonces or hashes instead."]);
    }
    if (script.includes("'unsafe-eval'")) {
      problems.push(['low', "Scripts allow 'unsafe-eval'", 'eval() and similar are permitted; injected strings can become code.']);
    }
    const broad = script.filter((s) => s === '*' || s === 'http:' || s === 'https:' || s === 'data:');
    if (broad.length && !strictDynamic) {
      problems.push(['medium', 'Script sources are too broad', `script-src allows ${broad.join(', ')}, which lets scripts load from almost any site.`]);
    }
  }
  const objectSrc = d['object-src'] || d['default-src'];
  if (!objectSrc || !objectSrc.includes("'none'")) {
    problems.push(['low', "object-src is not 'none'", "Plugins (<object>/<embed>) are rarely needed; set object-src 'none'."]);
  }
  if (!d['base-uri']) {
    problems.push(['low', 'base-uri is not set', "An injected <base> tag could redirect relative script URLs. Add base-uri 'self'."]);
  }

  if (!problems.length) {
    add({ id: 'csp', category: 'Content Security Policy', severity: 'pass', title: 'Content Security Policy looks solid', detail: shorten(value, 200) });
  }
  problems.forEach(([severity, title, detail], i) =>
    add({ id: `csp-${i}`, category: 'Content Security Policy', severity, title, detail, fix: 'Tighten the policy: ' + shorten(value, 160) }),
  );
}

function checkHeaders(ctx, add) {
  const h = ctx.headers;
  const cat = 'Security headers';

  if ((header(h, 'x-content-type-options') || '').toLowerCase().trim() === 'nosniff') {
    add({ id: 'xcto', category: cat, severity: 'pass', title: 'X-Content-Type-Options: nosniff' });
  } else {
    add({
      id: 'xcto', category: cat, severity: 'low',
      title: 'Missing X-Content-Type-Options',
      detail: 'Browsers may guess ("sniff") file types, which can turn an uploaded file into a script.',
      fix: 'Send: X-Content-Type-Options: nosniff',
    });
  }

  const xfo = (header(h, 'x-frame-options') || '').toUpperCase();
  if (ctx.csp['frame-ancestors'] || xfo.includes('DENY') || xfo.includes('SAMEORIGIN')) {
    add({ id: 'framing', category: cat, severity: 'pass', title: 'Protected against clickjacking' });
  } else {
    add({
      id: 'framing', category: cat, severity: 'medium',
      title: 'Page can be embedded by any site (clickjacking)',
      detail: 'Another site can load this page in a hidden frame and trick people into clicking things on it.',
      fix: "Send: Content-Security-Policy: frame-ancestors 'self' (or X-Frame-Options: DENY). This must be an HTTP header; it does not work in a <meta> tag.",
    });
  }

  const rp = (header(h, 'referrer-policy') || '').toLowerCase();
  if (!rp) {
    add({
      id: 'referrer', category: cat, severity: 'low',
      title: 'No Referrer-Policy',
      detail: 'Browsers fall back to a reasonable default, but an explicit policy avoids leaking full URLs (which can contain tokens) to other sites.',
      fix: 'Send: Referrer-Policy: strict-origin-when-cross-origin',
    });
  } else if (/unsafe-url|no-referrer-when-downgrade/.test(rp)) {
    add({
      id: 'referrer', category: cat, severity: 'medium',
      title: `Referrer-Policy is permissive (${rp})`,
      detail: 'Full page URLs, including query strings, are sent to every site this page links to or loads from.',
      fix: 'Use: Referrer-Policy: strict-origin-when-cross-origin',
    });
  } else {
    add({ id: 'referrer', category: cat, severity: 'pass', title: `Referrer-Policy: ${rp}` });
  }

  if (header(h, 'permissions-policy')) {
    add({ id: 'permissions', category: cat, severity: 'pass', title: 'Permissions-Policy set' });
  } else {
    add({
      id: 'permissions', category: cat, severity: 'info',
      title: 'No Permissions-Policy',
      detail: 'Optional: switches off browser features (camera, microphone, geolocation) the site never uses.',
      fix: 'Send: Permissions-Policy: camera=(), microphone=(), geolocation=()',
    });
  }

  const leaks = [];
  const server = header(h, 'server');
  if (server && /\d/.test(server)) leaks.push(`Server: ${server}`);
  for (const name of ['x-powered-by', 'x-aspnet-version', 'x-aspnetmvc-version', 'x-generator']) {
    const v = header(h, name);
    if (v) leaks.push(`${name}: ${v}`);
  }
  if (leaks.length) {
    add({
      id: 'disclosure', category: cat, severity: 'low',
      title: 'Server reveals software versions',
      detail: 'Version numbers help attackers look up known vulnerabilities for your exact software.',
      fix: 'Remove or blank these headers in your web server or framework config.',
      items: leaks.map((s) => shorten(s)),
    });
  }

  const acao = header(h, 'access-control-allow-origin');
  const acac = (header(h, 'access-control-allow-credentials') || '').toLowerCase() === 'true';
  if (acao && acac && (acao === '*' || acao === ctx.probeOrigin)) {
    add({
      id: 'cors', category: cat, severity: 'high',
      title: 'CORS lets any site read responses with the visitor’s cookies',
      detail: `The server answered an unrelated origin with Access-Control-Allow-Origin: ${acao} and Allow-Credentials: true.`,
      fix: 'Only echo origins from an explicit allow-list, and never combine credentials with a wildcard.',
    });
  }
}

function checkCookies(ctx, add) {
  if (!ctx.cookies.length) return;
  const cat = 'Cookies';
  const parsed = ctx.cookies.map((raw) => {
    const [pair, ...attrs] = raw.split(';');
    const lower = attrs.map((a) => a.trim().toLowerCase());
    return {
      name: pair.split('=')[0].trim() || '(unnamed)',
      secure: lower.includes('secure'),
      httpOnly: lower.includes('httponly'),
      sameSite: lower.some((a) => a.startsWith('samesite')),
    };
  });
  const https = ctx.finalUrl.protocol === 'https:';
  const noSecure = parsed.filter((c) => !c.secure).map((c) => c.name);
  const noHttpOnly = parsed.filter((c) => !c.httpOnly).map((c) => c.name);
  const noSameSite = parsed.filter((c) => !c.sameSite).map((c) => c.name);

  if (https && noSecure.length) {
    add({ id: 'cookie-secure', category: cat, severity: 'medium', title: 'Cookies without the Secure flag', detail: 'These cookies can be sent over plain HTTP and intercepted.', fix: 'Add Secure to every cookie.', items: list(noSecure) });
  }
  if (noHttpOnly.length) {
    add({ id: 'cookie-httponly', category: cat, severity: 'low', title: 'Cookies readable by JavaScript', detail: 'Without HttpOnly, an XSS bug can steal these cookies. Session cookies should always be HttpOnly.', fix: 'Add HttpOnly unless your own scripts must read the cookie.', items: list(noHttpOnly) });
  }
  if (noSameSite.length) {
    add({ id: 'cookie-samesite', category: cat, severity: 'low', title: 'Cookies without SameSite', detail: 'An explicit SameSite attribute documents and hardens cross-site request (CSRF) behaviour.', fix: 'Add SameSite=Lax (or Strict).', items: list(noSameSite) });
  }
  if (!(https && noSecure.length) && !noHttpOnly.length && !noSameSite.length) {
    add({ id: 'cookies', category: cat, severity: 'pass', title: `All ${parsed.length} cookie(s) are flagged correctly` });
  }
}

const SECRET_PATTERNS = [
  ['high', 'Private key', /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g],
  ['high', 'AWS access key ID', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['high', 'Stripe secret key', /\b(?:sk|rk)_live_[0-9a-zA-Z]{20,}\b/g],
  ['high', 'GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/g],
  ['high', 'Slack token', /\bxox[abpors]-[A-Za-z0-9-]{10,}\b/g],
  ['high', 'Anthropic API key', /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g],
  ['high', 'OpenAI API key', /\bsk-(?!ant-)(?:proj-)?[A-Za-z0-9_-]{32,}\b/g],
  ['low', 'Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
];

function mask(s) {
  return s.length <= 8 ? '****' : `${s.slice(0, 6)}…${'*'.repeat(6)} (${s.length} chars)`;
}

function checkContent(ctx, add) {
  const cat = 'Page content';
  const base = ctx.finalUrl;
  const https = base.protocol === 'https:';
  const tags = ctx.tags;

  if (https) {
    const active = [];
    const passive = [];
    for (const t of tags) {
      const ref =
        t.tag === 'link' ? ((t.attrs.rel || '').toLowerCase().includes('stylesheet') ? t.attrs.href : null) :
        t.tag === 'object' ? t.attrs.data : t.attrs.src;
      if (!ref || !/^\s*http:\/\//i.test(ref)) continue;
      (['script', 'link', 'iframe', 'object', 'embed'].includes(t.tag) ? active : passive).push(`<${t.tag}> ${shorten(ref.trim(), 90)}`);
    }
    if (active.length) {
      add({ id: 'mixed-active', category: cat, severity: 'high', title: 'Scripts or frames loaded over HTTP', detail: 'Browsers block these on an HTTPS page, so parts of the site break; if not blocked they could be swapped for malicious code.', fix: 'Load them with https:// URLs.', items: list(active) });
    }
    if (passive.length) {
      add({ id: 'mixed-passive', category: cat, severity: 'low', title: 'Images or media loaded over HTTP', detail: 'Mixed content: these can be viewed or replaced by someone on the network.', fix: 'Load them with https:// URLs.', items: list(passive) });
    }
    if (!active.length && !passive.length) {
      add({ id: 'mixed', category: cat, severity: 'pass', title: 'No mixed content' });
    }
  }

  const insecureForms = tags
    .filter((t) => t.tag === 'form' && t.attrs.action && /^\s*http:\/\//i.test(t.attrs.action))
    .map((t) => shorten(t.attrs.action.trim(), 90));
  if (insecureForms.length) {
    add({ id: 'form-http', category: cat, severity: 'high', title: 'Forms submit over plain HTTP', detail: 'Whatever people type into these forms is sent unencrypted.', fix: 'Point form actions at https:// URLs.', items: list(insecureForms) });
  }

  const noSri = [];
  for (const t of tags) {
    if (t.tag !== 'script' || !t.attrs.src) continue;
    const u = resolve(t.attrs.src, base);
    if (u && u.origin !== base.origin && /^https?:$/.test(u.protocol) && !('integrity' in t.attrs)) {
      noSri.push(shorten(u.href, 100));
    }
  }
  if (noSri.length) {
    add({
      id: 'sri', category: cat, severity: 'low',
      title: 'Third-party scripts without integrity checks',
      detail: 'If one of these servers or CDNs is compromised, the changed script runs on your site. Subresource Integrity (SRI) makes the browser refuse a modified file.',
      fix: 'Add integrity="sha384-…" crossorigin="anonymous" to pinned-version scripts, or self-host them.',
      items: list(noSri),
    });
  } else if (tags.some((t) => t.tag === 'script' && t.attrs.src)) {
    add({ id: 'sri', category: cat, severity: 'pass', title: 'Third-party scripts are pinned or self-hosted' });
  }

  const outdated = [];
  for (const t of tags) {
    const src = t.tag === 'script' ? t.attrs.src : null;
    if (!src) continue;
    const jq = /jquery[.\-@\/]?(?:min[.\-])?v?(\d+)\.(\d+)(?:\.(\d+))?/i.exec(src);
    if (jq) {
      const [maj, min] = [Number(jq[1]), Number(jq[2])];
      if (maj < 3 || (maj === 3 && min < 5)) outdated.push(`jQuery ${jq[1]}.${jq[2]}${jq[3] ? '.' + jq[3] : ''} (XSS fixes landed in 3.5.0)`);
    }
    if (/angular(?:js)?[.\-@\/]v?1\.\d+/i.test(src) || /angular\.js\/1\./i.test(src)) {
      outdated.push('AngularJS 1.x (end of life since January 2022)');
    }
  }
  if (outdated.length) {
    add({ id: 'outdated-libs', category: cat, severity: 'medium', title: 'Outdated JavaScript libraries', detail: 'These versions have publicly known vulnerabilities.', fix: 'Upgrade to a supported version.', items: list([...new Set(outdated)]) });
  }

  const blankNoOpener = tags.filter(
    (t) => t.tag === 'a' && (t.attrs.target || '').toLowerCase() === '_blank' && !/noopener|noreferrer/i.test(t.attrs.rel || ''),
  ).length;
  if (blankNoOpener) {
    add({
      id: 'noopener', category: cat, severity: 'info',
      title: `${blankNoOpener} link(s) open a new tab without rel="noopener"`,
      detail: 'Modern browsers now add noopener by default, but older ones let the opened page control yours (reverse tabnabbing).',
      fix: 'Add rel="noopener" to target="_blank" links.',
    });
  }

  const found = [];
  let worst = null;
  for (const [severity, label, re] of SECRET_PATTERNS) {
    for (const m of ctx.html.matchAll(re)) {
      if (found.length >= 10) break;
      found.push(`${label}: ${label === 'Private key' ? 'PEM private key block' : mask(m[0])}`);
      if (severity === 'high' || !worst) worst = severity;
    }
  }
  if (found.length) {
    add({
      id: 'secrets', category: cat, severity: worst,
      title: worst === 'high' ? 'Possible secret keys exposed in the page' : 'API keys visible in the page',
      detail: worst === 'high'
        ? 'Anything in the page source is public. If these are real keys, assume they are already compromised.'
        : 'Google browser keys are often meant to be public, but they should be restricted to your domain and APIs.',
      fix: worst === 'high'
        ? 'Revoke and rotate the keys now, then move the calls that need them to a server.'
        : 'Restrict the key by HTTP referrer and API in the Google Cloud console.',
      items: list(found),
    });
  } else if (ctx.html) {
    add({ id: 'secrets', category: cat, severity: 'pass', title: 'No secret keys found in the page source' });
  }
}

function checkDisclosure(ctx, add) {
  if (ctx.securityTxt) {
    add({ id: 'security-txt', category: 'Disclosure', severity: 'pass', title: 'security.txt published' });
  } else {
    add({
      id: 'security-txt', category: 'Disclosure', severity: 'info',
      title: 'No security.txt',
      detail: 'A /.well-known/security.txt file tells researchers how to report vulnerabilities to you.',
      fix: 'Publish one; see securitytxt.org for the format.',
    });
  }
}

// ---------- entry point ----------

/**
 * @param {object} obs
 * @param {string} obs.finalUrl        URL the page finally loaded from
 * @param {Record<string,string>} obs.headers  response headers, lower-cased names
 * @param {string[]} [obs.cookies]     raw Set-Cookie values
 * @param {string} [obs.html]          page body (HTML only)
 * @param {boolean|null} [obs.httpUpgrade]  does http:// redirect to https://? null = unknown
 * @param {boolean} [obs.securityTxt]
 * @param {string} [obs.probeOrigin]   Origin header the scanner sent
 */
export function analyze(obs) {
  const ctx = {
    finalUrl: new URL(obs.finalUrl),
    headers: obs.headers || {},
    cookies: obs.cookies || [],
    html: obs.html || '',
    httpUpgrade: obs.httpUpgrade ?? null,
    securityTxt: !!obs.securityTxt,
    probeOrigin: obs.probeOrigin,
    csp: {},
  };
  ctx.tags = extractTags(ctx.html, ['script', 'link', 'img', 'iframe', 'form', 'a', 'meta', 'source', 'video', 'audio', 'object', 'embed']);

  const findings = [];
  const add = (f) => findings.push(f);
  checkTransport(ctx, add);
  checkCsp(ctx, add);
  checkHeaders(ctx, add);
  checkCookies(ctx, add);
  checkContent(ctx, add);
  checkDisclosure(ctx, add);

  const order = { high: 0, medium: 1, low: 2, info: 3, pass: 4 };
  findings.sort((a, b) => order[a.severity] - order[b.severity]);

  const score = Math.max(0, 100 - findings.reduce((s, f) => s + PENALTY[f.severity], 0));
  const grade = score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 70 ? 'C' : score >= 60 ? 'D' : 'F';
  const counts = { high: 0, medium: 0, low: 0, info: 0, pass: 0 };
  for (const f of findings) counts[f.severity]++;
  return { score, grade, counts, findings };
}
