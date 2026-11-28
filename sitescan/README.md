# SiteScan

Paste a website address, get a plain-English security report with a fix for each issue.

- **Frontend** (`index.html`, `app.js`, `styles.css`) is static and served by GitHub Pages at `/sitescan/`.
- **API** (`worker/index.js`) is a Cloudflare Worker. Browsers cannot read another site's headers (CORS), so the scan runs server-side.
- **Engine** (`src/`) is shared, plain JavaScript with no dependencies: `guard.js` (which URLs may be fetched), `scan.js` (network), `analyze.js` (rules and scoring).

## What it checks

| Area | Checks |
|---|---|
| Transport | HTTPS, http:// → https:// redirect, HSTS and its max-age |
| CSP | present / report-only, `unsafe-inline` (unless nonce/hash), `unsafe-eval`, wildcard script sources, `object-src`, `base-uri`; `<meta>` CSP counts |
| Headers | clickjacking (`frame-ancestors` / `X-Frame-Options`), `nosniff`, Referrer-Policy, Permissions-Policy, version leaks (`Server`, `X-Powered-By`…), credentialed CORS |
| Cookies | Secure, HttpOnly, SameSite |
| Page | mixed content, forms posting over HTTP, third-party scripts without SRI, outdated jQuery / AngularJS, exposed keys (AWS, Stripe, GitHub, Slack, OpenAI, Anthropic, Google, private keys; always masked in the report) |
| Disclosure | `/.well-known/security.txt` |

Score starts at 100: high −20, medium −10, low −4. A ≥ 90, B ≥ 80, C ≥ 70, D ≥ 60, else F.

## Safety by design

- **Passive only.** It makes the same requests a visitor's browser makes: the page, the `http://` version and `security.txt`. It does not guess paths (`/.env`, `/.git`) or send payloads, because anyone can type anyone's URL.
- **SSRF guard.** Only http/https on ports 80/443, with no credentials in the URL. Localhost, private/link-local/cloud-metadata IPs, IPv6 literals and internal TLDs are refused. Redirects are followed by hand (max 5) and every hop is re-checked. Cloudflare Workers also cannot reach private networks, which covers DNS-rebinding tricks.
- **Limits.** 10 s timeout, 1.5 MB body cap, per-IP rate limit (10 scans/min), CORS restricted to `ALLOWED_ORIGINS`.
- **XSS-safe UI.** Report text comes from third-party sites, so it is only rendered with `textContent`. The page itself ships a strict CSP.

## Run locally

    npm test                                 # 23 tests, no dependencies needed
    ALLOW_PRIVATE=true npm run dev           # http://localhost:8787, can scan local test pages

## Deploy the API (one time, free tier)

1. Create a free Cloudflare account.
2. From this folder: `npx wrangler@4 login`, then `npm run deploy`.
3. Wrangler prints `https://sitescan.<your-account>.workers.dev`. Put that in `config.js`:
   `window.SITESCAN_API = 'https://sitescan.<your-account>.workers.dev';`
4. Commit and push. The page at `https://aryan23g.github.io/sitescan/` now works.

If you later use a custom domain for the API, add it to `connect-src` in the CSP in `index.html`.

## Limits

A good grade means the basics are in place, not that a site is secure. SiteScan cannot see server-side bugs (SQL injection, broken auth, logic flaws), and some sites serve automated visitors a different page; the report warns when it gets an error status back.
