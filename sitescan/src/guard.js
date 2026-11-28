// Decides which URLs the scanner is allowed to fetch. The scanner runs on a
// server, so without this anyone could make it request internal addresses
// (SSRF). Every redirect hop goes through the same check.

export class ScanError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'ScanError';
    this.status = status;
  }
}

// Turn what a person typed ("example.com", " https://x.org/page ") into a URL.
export function normalizeInput(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new ScanError('Enter a website address to scan.');
  }
  let text = input.trim();
  if (text.length > 2048) throw new ScanError('That address is too long.');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = 'https://' + text;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new ScanError('That does not look like a valid web address.');
  }
  return url;
}

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa', '.intranet', '.corp'];

function ipv4Parts(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
}

export function isPrivateIPv4([a, b]) {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

// Throws ScanError if the scanner must not fetch this URL.
export function assertAllowedTarget(url, { allowPrivate = false } = {}) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ScanError('Only http:// and https:// addresses can be scanned.');
  }
  if (url.username || url.password) {
    throw new ScanError('Addresses with a username or password in them cannot be scanned.');
  }
  if (allowPrivate) return;

  if (url.port && url.port !== '80' && url.port !== '443') {
    throw new ScanError('Only the standard web ports (80 and 443) can be scanned.');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[')) {
    throw new ScanError('Scan a domain name rather than an IPv6 address.');
  }
  const v4 = ipv4Parts(host);
  if (v4) {
    if (isPrivateIPv4(v4)) throw new ScanError('Private and internal network addresses cannot be scanned.');
    return;
  }
  if (host === 'localhost' || !host.includes('.') || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new ScanError('Private and internal network addresses cannot be scanned.');
  }
}
