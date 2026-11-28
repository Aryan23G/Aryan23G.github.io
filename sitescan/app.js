// SiteScan frontend. All report text comes from a third-party site, so it is
// only ever written with textContent, never innerHTML.

const $ = (sel) => document.querySelector(sel);
const isLocal = ['localhost', '127.0.0.1'].includes(location.hostname);
const API = ((window.SITESCAN_API || '').replace(/\/$/, '')) || (isLocal ? '/api' : '');

const form = $('#scan-form');
const input = $('#url');
const button = $('#scan-btn');
const status = $('#status');
const report = $('#report');
let current = null;
let filter = 'issues';

const SEV_LABEL = { high: 'High', medium: 'Medium', low: 'Low', info: 'Info', pass: 'Pass' };

function showStatus(text, kind = 'info') {
  status.hidden = false;
  status.className = `status ${kind}`;
  status.textContent = text;
}

async function runScan(target) {
  if (!API) {
    showStatus('The scanner backend is not connected yet. Deploy the Worker and set its URL in sitescan/config.js.', 'error');
    return;
  }
  button.disabled = true;
  button.textContent = 'Scanning…';
  report.hidden = true;
  showStatus(`Scanning ${target}…`);
  try {
    const res = await fetch(`${API}/scan?url=${encodeURIComponent(target)}`);
    const data = await res.json().catch(() => ({ error: 'The scanner returned an unreadable response.' }));
    if (!res.ok) throw new Error(data.error || `Scan failed (HTTP ${res.status}).`);
    current = data;
    if (data.warning) showStatus(data.warning, 'warn');
    else status.hidden = true;
    render(data);
    const u = new URL(location.href);
    u.searchParams.set('url', target);
    history.replaceState(null, '', u);
  } catch (err) {
    showStatus(err.message === 'Failed to fetch' ? 'Could not reach the scanner. Check your connection and try again.' : err.message, 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'Scan';
  }
}

function render(data) {
  const grade = $('#grade');
  grade.textContent = data.grade;
  grade.dataset.grade = data.grade;
  $('#scanned').textContent = data.finalUrl + (data.redirects.length ? `  (redirected from ${data.target})` : '');
  $('#score').textContent = `Score ${data.score}/100 · scanned in ${(data.durationMs / 1000).toFixed(1)}s`;

  const counts = $('#counts');
  counts.replaceChildren();
  for (const sev of ['high', 'medium', 'low', 'info', 'pass']) {
    if (!data.counts[sev]) continue;
    const li = document.createElement('li');
    li.className = `sev-${sev}`;
    li.textContent = `${data.counts[sev]} ${SEV_LABEL[sev].toLowerCase()}`;
    counts.append(li);
  }
  renderFindings();
  report.hidden = false;
  report.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
}

function renderFindings() {
  const box = $('#findings');
  box.replaceChildren();
  const tpl = $('#finding-tpl');
  const shown = current.findings.filter((f) =>
    filter === 'all' ? true : filter === 'pass' ? f.severity === 'pass' : f.severity !== 'pass',
  );
  if (!shown.length) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = filter === 'issues' ? 'No issues found. Nice work.' : 'Nothing to show.';
    box.append(p);
    return;
  }
  for (const f of shown) {
    const node = tpl.content.firstElementChild.cloneNode(true);
    node.classList.add(`sev-${f.severity}`);
    node.querySelector('.sev').textContent = SEV_LABEL[f.severity];
    node.querySelector('.title').textContent = f.title;
    node.querySelector('.cat').textContent = f.category;
    const detail = node.querySelector('.detail');
    if (f.detail) detail.textContent = f.detail; else detail.remove();
    const items = node.querySelector('.items');
    if (f.items?.length) {
      for (const it of f.items) {
        const li = document.createElement('li');
        li.textContent = it;
        items.append(li);
      }
    } else items.remove();
    const fix = node.querySelector('.fix');
    if (f.fix) fix.querySelector('span').textContent = f.fix; else fix.remove();
    if (f.severity === 'pass' && !f.detail) node.classList.add('plain');
    if (f.severity === 'high') node.open = true;
    box.append(node);
  }
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const target = input.value.trim();
  if (target) runScan(target);
});

document.querySelectorAll('.chip').forEach((chip) =>
  chip.addEventListener('click', () => {
    document.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === chip));
    filter = chip.dataset.filter;
    if (current) renderFindings();
  }),
);

$('#copy-link').addEventListener('click', async (e) => {
  try {
    await navigator.clipboard.writeText(location.href);
    e.target.textContent = 'Link copied';
  } catch {
    e.target.textContent = 'Copy failed';
  }
  setTimeout(() => (e.target.textContent = 'Copy link to report'), 1800);
});

$('#download').addEventListener('click', () => {
  if (!current) return;
  const blob = new Blob([JSON.stringify(current, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `sitescan-${new URL(current.finalUrl).hostname}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

const preset = new URLSearchParams(location.search).get('url');
if (preset) {
  input.value = preset;
  runScan(preset);
}
