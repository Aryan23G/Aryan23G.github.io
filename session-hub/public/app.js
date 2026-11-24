const $ = s => document.querySelector(s)
const USER = 'user'
const PAGE = 100

const state = {
  sessions: [],
  view: { type: 'all' },     // {type:'all'} | {type:'session', name} | {type:'search', q}
  tab: 'chat',
  messages: [],
  verdicts: new Map(),        // request_id -> {behavior, sender}
  anchored: false,            // showing a search hit, not the latest page
  lastRead: load('lastRead', {}),
  unread: {},
}

function load(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback } catch { return fallback }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch {}
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  })
  if (res.status === 401) { location.reload(); throw new Error('logged out') }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}
const qs = o => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null && v !== '')).toString()

// ---------- rendering helpers ----------

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

/** Small, safe markdown: fenced code, inline code, bold, links, paragraphs. */
function md(text) {
  const blocks = []
  let s = esc(text).replace(/```[\w-]*\n?([\s\S]*?)```/g, (_, code) => {
    blocks.push(`<pre><code>${code.replace(/\n$/, '')}</code></pre>`)
    return `\u0000${blocks.length - 1}\u0000`
  })
  s = s
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>')
  s = s.split(/\n{2,}/).map(p => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('')
  return s.replace(/<p>\u0000(\d+)\u0000<\/p>|\u0000(\d+)\u0000/g, (_, a, b) => blocks[a ?? b])
}

function time(ts) {
  const d = new Date(ts)
  const today = new Date().toDateString() === d.toDateString()
  return today ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

const otherParty = m => (m.sender === USER ? m.recipient : m.sender)
const status = s => (s.online ? 'online' : s.tmux ? 'starting' : 'stopped')
const current = () => (state.view.type === 'session' ? state.sessions.find(s => s.name === state.view.name) : null)

function relevant(m) {
  const v = state.view
  if (v.type === 'all') return true
  if (v.type === 'session') return m.sender === v.name || m.recipient === v.name
  return false
}

// ---------- sidebar ----------

function renderSessions() {
  const list = $('#sessionList')
  const totalUnread = Object.values(state.unread).reduce((a, b) => a + b, 0)
  document.title = totalUnread ? `(${totalUnread}) Session Hub` : 'Session Hub'
  const v = state.view
  const item = (name, sub, dot, active, badge) => `
    <button type="button" class="session${active ? ' active' : ''}" data-name="${esc(name)}">
      <span class="dot ${dot}"></span>
      <span class="meta"><span class="name">${esc(name === '' ? 'All activity' : name)}</span>
      ${sub ? `<span class="sub">${esc(sub)}</span>` : ''}</span>
      ${badge ? `<span class="badge">${badge}</span>` : ''}
    </button>`
  list.innerHTML =
    item('', 'Every message, every session', 'online', v.type === 'all', 0) +
    `<div class="list-label">Sessions</div>` +
    (state.sessions.length
      ? state.sessions.map(s => item(s.name, s.description || s.cwd || status(s), status(s),
          v.type === 'session' && v.name === s.name, state.unread[s.name] || 0)).join('')
      : `<p class="empty" style="font-size:13px;padding:8px 10px">No sessions yet.</p>`)
}

$('#sessionList').addEventListener('click', e => {
  const btn = e.target.closest('.session')
  if (!btn) return
  const name = btn.dataset.name
  open(name ? { type: 'session', name } : { type: 'all' })
  closeDrawer()
})

// ---------- header ----------

function renderHeader() {
  const v = state.view
  const s = current()
  $('#title').textContent = v.type === 'all' ? 'All activity' : v.type === 'search' ? `Search: ${v.q}` : v.name
  $('#subtitle').textContent = s ? [status(s), s.cwd].filter(Boolean).join(' · ')
    : v.type === 'search' ? `${state.messages.length} result${state.messages.length === 1 ? '' : 's'}` : ''
  $('#tabs').hidden = !s
  $('#stopBtn').hidden = !(s && s.tmux)
  if (!s && state.tab === 'term') setTab('chat')
  for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.tab === state.tab)

  const composer = $('#composer')
  composer.hidden = v.type === 'search' || state.tab === 'term'
  const sel = $('#toSelect')
  sel.hidden = v.type !== 'all'
  if (v.type === 'all') {
    const prev = sel.value
    sel.innerHTML = state.sessions.map(s => `<option value="${esc(s.name)}">to ${esc(s.name)}</option>`).join('')
    if (prev && state.sessions.some(s => s.name === prev)) sel.value = prev
  }
  $('#input').placeholder = v.type === 'session' ? `Message ${v.name}` : 'Message'
}

// ---------- messages ----------

function messageHTML(m) {
  const v = state.view
  if (m.kind === 'permission_verdict') return '' // shown on its request card
  if (m.kind === 'system') {
    return `<div class="msg system" data-id="${m.id}"><div class="bubble">${esc(m.body)} · ${time(m.created_at)}</div></div>`
  }
  if (m.kind === 'permission_request') {
    const meta = m.meta || {}
    const verdict = state.verdicts.get(meta.request_id)
    return `<div class="msg perm" data-id="${m.id}">
      <div class="who"><b>${esc(m.sender)}</b> needs approval · ${time(m.created_at)}</div>
      <div class="bubble">
        <div class="tool">${esc(meta.tool_name || 'Tool')}</div>
        <div>${esc(meta.description || '')}</div>
        ${meta.input_preview ? `<pre>${esc(meta.input_preview)}</pre>` : ''}
        ${verdict
          ? `<div class="done">${verdict.behavior === 'allow' ? 'Allowed' : 'Denied'}${verdict.sender && verdict.sender !== USER ? ` by ${esc(verdict.sender)}` : ''}</div>`
          : `<div class="actions">
               <button class="btn primary" data-verdict="allow" data-session="${esc(m.sender)}" data-req="${esc(meta.request_id)}">Allow</button>
               <button class="btn" data-verdict="deny" data-session="${esc(m.sender)}" data-req="${esc(meta.request_id)}">Deny</button>
             </div>`}
      </div></div>`
  }
  const mine = m.sender === USER
  const peer = m.sender !== USER && m.recipient !== USER
  const showRoute = v.type !== 'session' || peer
  const who = showRoute
    ? `<b>${esc(mine ? 'You' : m.sender)}</b> → ${esc(m.recipient === USER ? 'you' : m.recipient)}`
    : mine ? 'You' : `<b>${esc(m.sender)}</b>`
  return `<div class="msg${mine ? ' me' : ''}${peer ? ' peer' : ''}${state.hit === m.id ? ' hit' : ''}" data-id="${m.id}">
    <div class="who">${who} · ${time(m.created_at)}</div>
    <div class="bubble">${md(m.body)}</div>
    ${m._queued ? '<div class="queued">Queued: session is offline</div>' : ''}
  </div>`
}

function renderMessages({ keepScroll = false } = {}) {
  const box = $('#messages')
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80
  const prevHeight = box.scrollHeight
  const v = state.view
  let html = ''
  if (state.messages.length >= PAGE && v.type !== 'search') {
    html += `<button class="btn ghost load-more" id="loadMore" type="button">Load earlier</button>`
  }
  html += state.messages.map(messageHTML).join('')
  if (!state.messages.length) {
    html = `<div class="empty">${v.type === 'search' ? 'No matches.'
      : v.type === 'session' ? `No messages with ${esc(v.name)} yet. Say hi below.`
      : 'Nothing here yet. Start a session, or run <code>session-hub here main</code> in a terminal.'}</div>`
  }
  if (state.anchored) html += `<button class="btn ghost load-more" id="jumpLatest" type="button">Jump to latest</button>`
  box.innerHTML = html
  if (state.hit) {
    box.querySelector(`[data-id="${state.hit}"]`)?.scrollIntoView({ block: 'center' })
  } else if (keepScroll) {
    box.scrollTop = box.scrollHeight - prevHeight
  } else if (atBottom || !keepScroll) {
    box.scrollTop = box.scrollHeight
  }
}

function indexVerdicts(rows) {
  for (const m of rows) {
    if (m.kind === 'permission_verdict' && m.meta?.request_id) state.verdicts.set(m.meta.request_id, { behavior: m.meta.behavior, sender: m.sender })
  }
}

async function loadView() {
  const v = state.view
  state.hit = null
  state.anchored = false
  if (v.type === 'search') {
    state.messages = await api('GET', `/api/messages?${qs({ q: v.q, limit: 200 })}`)
  } else {
    state.messages = await api('GET', `/api/messages?${qs({ session: v.name, limit: PAGE })}`)
  }
  indexVerdicts(state.messages)
  markRead()
  renderHeader()
  renderMessages()
}

async function open(view, { anchor } = {}) {
  state.view = view
  if (view.type !== 'session') setTab('chat', false)
  renderSessions()
  renderHeader()
  if (anchor) {
    const [older, newer] = await Promise.all([
      api('GET', `/api/messages?${qs({ session: view.name, before: anchor + 1, limit: 40 })}`),
      api('GET', `/api/messages?${qs({ session: view.name, after: anchor, limit: 40 })}`),
    ])
    state.messages = [...older, ...newer]
    state.hit = anchor
    state.anchored = newer.length === 40
    indexVerdicts(state.messages)
    markRead()
    renderMessages()
    state.hit = null
  } else {
    await loadView()
  }
  if (state.tab === 'term') refreshScreen()
}

$('#messages').addEventListener('click', async e => {
  if (e.target.id === 'loadMore') {
    const v = state.view
    const older = await api('GET', `/api/messages?${qs({ session: v.name, before: state.messages[0]?.id, limit: PAGE })}`)
    indexVerdicts(older)
    state.messages = [...older, ...state.messages]
    renderMessages({ keepScroll: true })
    if (older.length < PAGE) $('#loadMore')?.remove()
    return
  }
  if (e.target.id === 'jumpLatest') return loadView()
  const vb = e.target.closest('[data-verdict]')
  if (vb) {
    vb.parentElement.querySelectorAll('button').forEach(b => (b.disabled = true))
    try {
      await api('POST', `/api/sessions/${encodeURIComponent(vb.dataset.session)}/permission`, { request_id: vb.dataset.req, behavior: vb.dataset.verdict })
    } catch (err) { alert(err.message); vb.parentElement.querySelectorAll('button').forEach(b => (b.disabled = false)) }
    return
  }
  // In search results, tap a message to open it in context.
  const msg = e.target.closest('.msg')
  if (msg && state.view.type === 'search' && !e.target.closest('a')) {
    const m = state.messages.find(x => x.id === Number(msg.dataset.id))
    if (!m) return
    const name = otherParty(m) === USER ? m.sender : otherParty(m)
    open({ type: 'session', name }, { anchor: m.id })
  }
})

// ---------- unread ----------

function markRead() {
  if (state.view.type !== 'session' || document.hidden) return
  const name = state.view.name
  const last = state.messages.at(-1)?.id
  if (last) state.lastRead[name] = Math.max(state.lastRead[name] || 0, last)
  state.unread[name] = 0
  save('lastRead', state.lastRead)
  renderSessions()
}

function computeUnread() {
  for (const s of state.sessions) {
    const last = Number(s.last_message_id || 0)
    if (state.lastRead[s.name] === undefined) state.lastRead[s.name] = last // first time we see it
    else if (state.unread[s.name] === undefined && last > state.lastRead[s.name]) state.unread[s.name] = 1 // "something new"
  }
  save('lastRead', state.lastRead)
}

// ---------- live events ----------

function connect() {
  const es = new EventSource('/api/events')
  let first = true
  es.onopen = () => {
    $('#conn').classList.add('live')
    if (!first) loadView().catch(() => {}) // catch up on anything missed while disconnected
    first = false
  }
  es.onerror = () => $('#conn').classList.remove('live')
  es.addEventListener('sessions', e => {
    state.sessions = JSON.parse(e.data)
    computeUnread()
    renderSessions()
    renderHeader()
  })
  es.addEventListener('message', e => {
    const m = JSON.parse(e.data)
    indexVerdicts([m])
    if (relevant(m) && !state.anchored) {
      if (!state.messages.some(x => x.id === m.id)) state.messages.push(m)
      if (m.kind === 'permission_verdict') renderMessages()
      else {
        const box = $('#messages')
        const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120
        box.querySelector('.empty')?.remove()
        box.insertAdjacentHTML('beforeend', messageHTML(m))
        if (atBottom || m.sender === USER) box.scrollTop = box.scrollHeight
      }
      markRead()
    } else if (m.kind === 'permission_verdict') {
      renderMessages()
    }
    if (m.sender !== USER && m.recipient === USER) {
      const viewing = state.view.type === 'session' && state.view.name === m.sender && !document.hidden
      if (!viewing) {
        state.unread[m.sender] = (state.unread[m.sender] || 0) + 1
        renderSessions()
        notify(m)
      }
    }
  })
}

function notify(m) {
  if (!('Notification' in window) || Notification.permission !== 'granted' || !document.hidden) return
  const title = m.kind === 'permission_request' ? `${m.sender} needs approval` : m.sender
  const n = new Notification(title, { body: m.body.slice(0, 200), tag: `hub-${m.sender}` })
  n.onclick = () => { window.focus(); open({ type: 'session', name: m.sender }); n.close() }
}

$('#notifyBtn').addEventListener('click', async () => {
  if (!('Notification' in window)) return alert('This browser does not support notifications.')
  const p = await Notification.requestPermission()
  $('#notifyBtn').textContent = p === 'granted' ? 'Notifications on' : 'Notifications blocked'
})
if ('Notification' in window && Notification.permission === 'granted') $('#notifyBtn').textContent = 'Notifications on'

document.addEventListener('visibilitychange', () => { if (!document.hidden) markRead() })

// ---------- composer ----------

const input = $('#input')
function autosize() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, window.innerHeight * 0.4) + 'px' }
input.addEventListener('input', autosize)
input.addEventListener('keydown', e => {
  const touch = matchMedia('(pointer: coarse)').matches
  if (e.key === 'Enter' && !e.shiftKey && !touch && !e.isComposing) { e.preventDefault(); $('#composer').requestSubmit() }
})

$('#composer').addEventListener('submit', async e => {
  e.preventDefault()
  const body = input.value.trim()
  if (!body) return
  const to = state.view.type === 'session' ? state.view.name : $('#toSelect').value
  if (!to) return alert('Start a session first.')
  $('#sendBtn').disabled = true
  try {
    const r = await api('POST', '/api/messages', { to, body })
    input.value = ''
    autosize()
    if (r.queued && r.message) {
      const el = document.querySelector(`.msg[data-id="${r.message.id}"]`)
      el?.insertAdjacentHTML('beforeend', '<div class="queued">Queued: session is offline</div>')
    }
  } catch (err) {
    alert(err.message)
  } finally {
    $('#sendBtn').disabled = false
    input.focus()
  }
})

// ---------- search ----------

$('#searchForm').addEventListener('submit', e => {
  e.preventDefault()
  const q = $('#searchInput').value.trim()
  if (q) { open({ type: 'search', q }); closeDrawer() }
})

// ---------- tabs / terminal ----------

let screenTimer = null
function setTab(tab, refresh = true) {
  state.tab = tab
  $('#chatPane').hidden = tab !== 'chat'
  $('#termPane').hidden = tab !== 'term'
  clearInterval(screenTimer)
  if (tab === 'term' && refresh) {
    refreshScreen()
    screenTimer = setInterval(refreshScreen, 1500)
  }
  renderHeader()
}
document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => setTab(t.dataset.tab)))

async function refreshScreen() {
  const s = current()
  const pre = $('#screen')
  if (!s) return
  if (!s.tmux) { pre.textContent = `${s.name} has no tmux window (it may run in a terminal via "session-hub here", or be stopped).`; return }
  try {
    const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40
    const { screen } = await api('GET', `/api/sessions/${encodeURIComponent(s.name)}/screen?lines=300`)
    if (pre.textContent !== screen) {
      pre.textContent = screen.replace(/\s+$/, '')
      if (atBottom) pre.scrollTop = pre.scrollHeight
    }
  } catch (err) { pre.textContent = err.message }
}

$('#termPane').addEventListener('click', async e => {
  const b = e.target.closest('[data-keys]')
  if (!b || !current()) return
  await api('POST', `/api/sessions/${encodeURIComponent(current().name)}/keys`, { keys: [b.dataset.keys] }).catch(err => alert(err.message))
  setTimeout(refreshScreen, 250)
})
$('#typeForm').addEventListener('submit', async e => {
  e.preventDefault()
  const text = $('#typeInput').value
  if (!current() || !text) return
  await api('POST', `/api/sessions/${encodeURIComponent(current().name)}/keys`, { text, keys: ['Enter'] }).catch(err => alert(err.message))
  $('#typeInput').value = ''
  setTimeout(refreshScreen, 300)
})

$('#stopBtn').addEventListener('click', async () => {
  const s = current()
  if (!s || !confirm(`Stop ${s.name}? Its tmux window is killed; history is kept.`)) return
  await api('DELETE', `/api/sessions/${encodeURIComponent(s.name)}`).catch(err => alert(err.message))
})

// ---------- new session ----------

const dialog = $('#newDialog')
$('#newBtn').addEventListener('click', () => { $('#newError').hidden = true; dialog.showModal(); closeDrawer() })
$('#newForm').addEventListener('submit', async e => {
  if (e.submitter?.value !== 'ok') return
  e.preventDefault()
  const data = Object.fromEntries(new FormData(e.target))
  try {
    await api('POST', '/api/sessions', data)
    dialog.close()
    e.target.reset()
    open({ type: 'session', name: data.name })
  } catch (err) {
    $('#newError').textContent = err.message
    $('#newError').hidden = false
  }
})

// ---------- drawer (phone) ----------

const closeDrawer = () => $('#app').classList.remove('drawer')
$('#menuBtn').addEventListener('click', () => $('#app').classList.add('drawer'))
$('#scrim').addEventListener('click', closeDrawer)

// ---------- boot ----------

const initial = new URLSearchParams(location.search).get('s')
connect()
open(initial ? { type: 'session', name: initial } : { type: 'all' })
