import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { ROOT, USER, NAME_RE, config } from './config.js'
import * as db from './db.js'
import * as tmux from './tmux.js'

const PUBLIC = path.join(ROOT, 'public')
const PERMISSION_REPLY_RE = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i

// ---- live connections ------------------------------------------------------
const uiClients = new Set()        // browser SSE responses
const channels = new Map()         // session name -> Set of channel SSE responses

function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}
function broadcastUI(event, data) {
  for (const res of uiClients) sse(res, event, data)
}
function pushToChannel(name, event, data) {
  const set = channels.get(name)
  if (!set?.size) return false
  for (const res of set) sse(res, event, data)
  return true
}
const online = name => (channels.get(name)?.size ?? 0) > 0

// ---- core operations (shared by HTTP routes) -------------------------------

/** Store a message, push it to its recipient's channel, and show it in the UI. */
async function send({ from, to, body, kind = 'chat', meta = {} }) {
  if (!NAME_RE.test(to) && to !== USER) throw httpError(400, `bad recipient: ${to}`)
  if (!body?.trim()) throw httpError(400, 'empty message')

  // "yes abcde" / "no abcde" typed to a session answers a pending permission prompt.
  const verdict = to !== USER && PERMISSION_REPLY_RE.exec(body)
  if (verdict) return answerPermission(to, verdict[2].toLowerCase(), verdict[1][0].toLowerCase() === 'y' ? 'allow' : 'deny', from)

  const msg = await db.insertMessage({ sender: from, recipient: to, body, kind, meta, delivered: to === USER })
  broadcastUI('message', msg)
  if (to !== USER) pushToChannel(to, 'message', msg) // delivered_at set when the channel acks
  return { message: msg, queued: to !== USER && !online(to) }
}

async function answerPermission(session, requestId, behavior, from = USER) {
  const msg = await db.insertMessage({
    sender: from, recipient: session, kind: 'permission_verdict', delivered: true,
    body: `${behavior === 'allow' ? 'Allowed' : 'Denied'} ${requestId}`,
    meta: { request_id: requestId, behavior },
  })
  broadcastUI('message', msg)
  const delivered = pushToChannel(session, 'permission', { request_id: requestId, behavior })
  return { message: msg, queued: !delivered }
}

async function sessionsWithStatus() {
  const [rows, running] = await Promise.all([db.listSessions(), tmux.alive()])
  const byName = new Map(rows.map(r => [r.name, r]))
  for (const name of [...running, ...channels.keys()]) {
    if (!byName.has(name)) byName.set(name, { name, cwd: null, description: null })
  }
  return [...byName.values()].map(s => ({
    ...s,
    tmux: running.has(s.name),
    online: online(s.name),
  }))
}

async function emitSessions() {
  broadcastUI('sessions', await sessionsWithStatus())
}

async function spawnSession({ name, cwd, prompt, description, by = USER }) {
  if (!NAME_RE.test(name || '')) throw httpError(400, 'name must be lowercase letters, digits, - or _ (max 40)')
  const dir = path.resolve((cwd || os.homedir()).replace(/^~(?=$|\/)/, os.homedir()))
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw httpError(400, `not a directory: ${dir}`)
  await tmux.spawn({ name, cwd: dir, prompt })
  await db.upsertSession({ name, cwd: dir, description })
  const note = await db.insertMessage({
    sender: by, recipient: name, kind: 'system', delivered: true,
    body: `Started session "${name}" in ${dir}${prompt ? `\nInitial prompt: ${prompt}` : ''}`,
  })
  broadcastUI('message', note)
  setTimeout(emitSessions, 300)
  return { name, cwd: dir, tmux: tmux.target(name) }
}

// ---- HTTP plumbing -----------------------------------------------------------

function httpError(status, message) {
  return Object.assign(new Error(message), { status })
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b))
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

function authed(req) {
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  if (bearer && safeEqual(bearer, config.token)) return true
  const cookie = (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith('hub_token='))
  return !!cookie && safeEqual(decodeURIComponent(cookie.slice(10)), config.token)
}

async function readBody(req) {
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > 1_000_000) throw httpError(413, 'body too large')
  }
  if (!raw) return {}
  if ((req.headers['content-type'] || '').includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(raw))
  }
  try { return JSON.parse(raw) } catch { throw httpError(400, 'invalid JSON') }
}

function json(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(data))
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' }

function serveFile(res, file) {
  res.writeHead(200, {
    'content-type': MIME[path.extname(file)] || 'application/octet-stream',
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  })
  fs.createReadStream(file).pipe(res)
}

function openSSE(req, res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.write(': connected\n\n')
  const ping = setInterval(() => res.write(': ping\n\n'), 20_000)
  req.on('close', () => clearInterval(ping))
}

// ---- routes ------------------------------------------------------------------

const routes = []
const route = (method, pattern, handler) =>
  routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), handler })

// Web UI
route('GET', '/', (req, res) => serveFile(res, path.join(PUBLIC, authed(req) ? 'index.html' : 'login.html')))
route('POST', '/login', async (req, res) => {
  const { token } = await readBody(req)
  if (!token || !safeEqual(token, config.token)) {
    res.writeHead(303, { location: '/?bad=1' }); return res.end()
  }
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''
  res.writeHead(303, {
    'set-cookie': `hub_token=${encodeURIComponent(config.token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000${secure}`,
    location: '/',
  })
  res.end()
})
route('POST', '/logout', (req, res) => {
  res.writeHead(303, { 'set-cookie': 'hub_token=; Path=/; Max-Age=0', location: '/' }); res.end()
})

route('GET', '/api/events', async (req, res) => {
  openSSE(req, res)
  uiClients.add(res)
  req.on('close', () => uiClients.delete(res))
  sse(res, 'sessions', await sessionsWithStatus())
})

route('GET', '/api/sessions', async (req, res) => json(res, 200, await sessionsWithStatus()))
route('POST', '/api/sessions', async (req, res) => json(res, 201, await spawnSession(await readBody(req))))
route('DELETE', '/api/sessions/:name', async (req, res, { name }, url) => {
  if (await tmux.isAlive(name)) await tmux.kill(name)
  if (url.searchParams.get('forget') === '1') await db.deleteSession(name)
  await emitSessions()
  json(res, 200, { ok: true })
})
route('GET', '/api/sessions/:name/screen', async (req, res, { name }, url) => {
  if (!(await tmux.isAlive(name))) throw httpError(404, `no tmux session for ${name}`)
  json(res, 200, { screen: await tmux.capture(name, url.searchParams.get('lines')) })
})
route('POST', '/api/sessions/:name/keys', async (req, res, { name }) => {
  if (!(await tmux.isAlive(name))) throw httpError(404, `no tmux session for ${name}`)
  await tmux.sendKeys(name, await readBody(req))
  json(res, 200, { ok: true })
})
route('POST', '/api/sessions/:name/permission', async (req, res, { name }) => {
  const { request_id, behavior, from } = await readBody(req)
  if (!/^[a-km-z]{5}$/.test(request_id || '') || !['allow', 'deny'].includes(behavior)) throw httpError(400, 'bad verdict')
  json(res, 200, await answerPermission(name, request_id, behavior, from || USER))
})

route('GET', '/api/messages', async (req, res, _, url) => {
  const q = Object.fromEntries(url.searchParams)
  json(res, 200, await db.listMessages(q))
})
route('POST', '/api/messages', async (req, res) => {
  const { from = USER, to, body, meta } = await readBody(req)
  json(res, 201, await send({ from, to, body, meta }))
})

// Channel servers (one per Claude session)
route('GET', '/api/channel/:name/stream', async (req, res, { name }, url) => {
  if (!NAME_RE.test(name)) throw httpError(400, 'bad name')
  await db.upsertSession({ name, cwd: url.searchParams.get('cwd') || null })
  openSSE(req, res)
  if (!channels.has(name)) channels.set(name, new Set())
  channels.get(name).add(res)
  const touch = setInterval(() => db.touchSession(name).catch(() => {}), 60_000)
  req.on('close', () => {
    clearInterval(touch)
    channels.get(name)?.delete(res)
    emitSessions().catch(() => {})
  })
  // Flush anything that arrived while the session was offline.
  for (const msg of await db.undelivered(name)) sse(res, 'message', msg)
  await emitSessions()
})
route('POST', '/api/channel/:name/ack', async (req, res, { name }) => {
  const { ids = [] } = await readBody(req)
  await db.markDelivered(name, ids.map(Number).filter(Number.isFinite))
  json(res, 200, { ok: true })
})
route('POST', '/api/channel/:name/permission_request', async (req, res, { name }) => {
  const { request_id, tool_name, description, input_preview } = await readBody(req)
  const msg = await db.insertMessage({
    sender: name, recipient: USER, kind: 'permission_request', delivered: true,
    body: `Wants to run ${tool_name}: ${description}\n${input_preview}`,
    meta: { request_id, tool_name, description, input_preview },
  })
  broadcastUI('message', msg)
  json(res, 200, { ok: true })
})
// Session-control tools exposed to Claude via the channel.
route('POST', '/api/channel/:name/spawn', async (req, res, { name }) =>
  json(res, 201, await spawnSession({ ...(await readBody(req)), by: name })))

// ---- server ------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local')
  try {
    if (req.method === 'GET' && /^\/[\w.-]+\.(js|css|svg|webmanifest)$/.test(url.pathname)) {
      const file = path.join(PUBLIC, url.pathname)
      if (fs.existsSync(file)) return serveFile(res, file)
    }
    for (const r of routes) {
      const m = req.method === r.method && r.re.exec(url.pathname)
      if (!m) continue
      const open = ['/', '/login'].includes(url.pathname)
      if (!open && !authed(req)) throw httpError(401, 'unauthorized')
      const params = Object.fromEntries(Object.entries(m.groups || {}).map(([k, v]) => [k, decodeURIComponent(v)]))
      return await r.handler(req, res, params, url)
    }
    throw httpError(404, 'not found')
  } catch (err) {
    if (!err.status) console.error(err)
    if (!res.headersSent) json(res, err.status || 500, { error: err.message })
    else res.end()
  }
})

export async function start() {
  await db.migrate()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, resolve)
  })
  console.log(`session-hub listening on http://${config.host}:${config.port}`)
  return server
}
