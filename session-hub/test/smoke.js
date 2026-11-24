// End-to-end smoke test: real hub + Postgres + tmux, with an MCP client
// standing in for Claude Code on the other side of each channel server.
//
//   SESSION_HUB_DATABASE_URL=postgres:///session_hub_test node test/smoke.js
//
// Uses a throwaway SESSION_HUB_HOME and a fake `claude` binary. WIPES the
// messages/sessions tables of the database you point it at.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'session-hub-test-'))
const fakeClaude = path.join(home, 'fake-claude.sh')
fs.writeFileSync(fakeClaude, [
  '#!/usr/bin/env bash',
  'echo "WARNING: Loading development channels"',
  'echo "  ❯ 1. I am using this for local development"',
  'echo "    2. Exit"',
  'read -r _',
  'echo "CONFIRMED args: $*"',
  'sleep 60',
].join('\n'), { mode: 0o755 })

Object.assign(process.env, {
  SESSION_HUB_HOME: home,
  SESSION_HUB_PORT: '7979',
  SESSION_HUB_TOKEN: 'test-token',
  SESSION_HUB_TMUX_PREFIX: 'hubtest-',
  SESSION_HUB_CLAUDE_BIN: fakeClaude,
  SESSION_HUB_DATABASE_URL: process.env.SESSION_HUB_DATABASE_URL || 'postgres:///session_hub_test',
})

const { start } = await import('../src/hub.js')
const db = await import('../src/db.js')
const tmux = await import('../src/tmux.js')
const { writeMcpConfig } = await import('../src/config.js')

const BASE = 'http://127.0.0.1:7979'
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function api(method, p, body, headers = {}) {
  const res = await fetch(BASE + p, {
    method,
    headers: { authorization: 'Bearer test-token', 'content-type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, data: await res.json().catch(() => null) }
}
async function until(fn, what, ms = 8000) {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`)
    await sleep(100)
  }
}

/** Connect a channel server the way Claude Code would, from its generated MCP config. */
async function connectChannel(name) {
  const cfg = JSON.parse(fs.readFileSync(writeMcpConfig(name), 'utf8')).mcpServers['session-hub']
  const events = []
  const client = new Client({ name: 'fake-claude-code', version: '0' })
  client.fallbackNotificationHandler = async n => { events.push(n) }
  await client.connect(new StdioClientTransport({ command: cfg.command, args: cfg.args, env: { ...cfg.env, PATH: process.env.PATH }, stderr: 'ignore' }))
  return { client, events }
}

const results = []
async function step(name, fn) {
  try { await fn(); results.push(`ok   ${name}`); console.log(`ok   ${name}`) } catch (err) { results.push(`FAIL ${name}`); console.error(`FAIL ${name}\n`, err); process.exitCode = 1 }
}

await db.migrate()
await db.pool.query('TRUNCATE messages, sessions RESTART IDENTITY')
await start()

let alpha, beta
const uiEvents = []
const ui = new AbortController()

await step('rejects unauthenticated API calls', async () => {
  const res = await fetch(BASE + '/api/sessions')
  assert.equal(res.status, 401)
})

await step('login sets a cookie that unlocks the UI', async () => {
  const res = await fetch(BASE + '/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'token=test-token' })
  const cookie = res.headers.get('set-cookie').split(';')[0]
  const page = await (await fetch(BASE + '/', { headers: { cookie } })).text()
  assert.match(page, /id="composer"/)
  const bad = await fetch(BASE + '/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'token=nope' })
  assert.equal(bad.headers.get('location'), '/?bad=1')
  // keep a UI event stream open for later checks
  fetch(BASE + '/api/events', { headers: { cookie }, signal: ui.signal }).then(async r => {
    const dec = new TextDecoder()
    for await (const c of r.body) uiEvents.push(dec.decode(c))
  }).catch(() => {})
})

await step('channel declares claude/channel + permission capabilities and tools', async () => {
  alpha = await connectChannel('alpha')
  const caps = alpha.client.getServerCapabilities()
  assert.deepEqual(caps.experimental['claude/channel'], {})
  assert.deepEqual(caps.experimental['claude/channel/permission'], {})
  const tools = (await alpha.client.listTools()).tools.map(t => t.name)
  for (const t of ['send_message', 'search_history', 'recent_messages', 'list_sessions', 'spawn_session', 'read_screen', 'send_keys', 'stop_session']) assert.ok(tools.includes(t), t)
  assert.match(alpha.client.getInstructions(), /send_message/)
  await until(async () => (await api('GET', '/api/sessions')).data.find(s => s.name === 'alpha')?.online, 'alpha online')
})

await step('a message typed in the UI is pushed into the session as a channel event', async () => {
  const r = await api('POST', '/api/messages', { to: 'alpha', body: 'hello from my phone' })
  assert.equal(r.status, 201)
  assert.equal(r.data.queued, false)
  const ev = await until(() => alpha.events.find(e => e.method === 'notifications/claude/channel'), 'channel event')
  assert.equal(ev.params.content, 'hello from my phone')
  assert.equal(ev.params.meta.from, 'user')
  assert.equal(ev.params.meta.msg_id, String(r.data.message.id))
  for (const k of Object.keys(ev.params.meta)) assert.match(k, /^[A-Za-z0-9_]+$/)
  await until(async () => (await db.pool.query('SELECT delivered_at FROM messages WHERE id=$1', [r.data.message.id])).rows[0].delivered_at, 'ack')
})

await step('the session replies with send_message and it reaches the UI', async () => {
  const res = await alpha.client.callTool({ name: 'send_message', arguments: { to: 'user', text: 'hi back, deploying now' } })
  assert.equal(res.content[0].text, 'sent')
  const msgs = (await api('GET', '/api/messages?session=alpha')).data
  assert.deepEqual(msgs.map(m => [m.sender, m.recipient, m.body]).slice(-2), [['user', 'alpha', 'hello from my phone'], ['alpha', 'user', 'hi back, deploying now']])
  await until(() => uiEvents.join('').includes('hi back, deploying now'), 'UI SSE event')
})

await step('messages to an offline session queue and flush when it connects', async () => {
  const r = await alpha.client.callTool({ name: 'send_message', arguments: { to: 'beta', text: 'beta, please run the migrations' } })
  assert.match(r.content[0].text, /queued/)
  beta = await connectChannel('beta')
  const ev = await until(() => beta.events.find(e => e.method === 'notifications/claude/channel'), 'queued delivery')
  assert.equal(ev.params.content, 'beta, please run the migrations')
  assert.equal(ev.params.meta.from, 'alpha')
})

await step('sessions can talk to each other', async () => {
  await beta.client.callTool({ name: 'send_message', arguments: { to: 'alpha', text: 'migrations done' } })
  const ev = await until(() => alpha.events.find(e => e.params?.content === 'migrations done'), 'peer message')
  assert.equal(ev.params.meta.from, 'beta')
})

await step('permission prompts relay to the UI and verdicts come back', async () => {
  await alpha.client.notification({
    method: 'notifications/claude/channel/permission_request',
    params: { request_id: 'abcde', tool_name: 'Bash', description: 'Run tests', input_preview: 'npm test' },
  })
  const req = await until(async () => (await api('GET', '/api/messages?session=alpha')).data.find(m => m.kind === 'permission_request'), 'permission request')
  assert.equal(req.meta.request_id, 'abcde')
  await api('POST', '/api/sessions/alpha/permission', { request_id: 'abcde', behavior: 'allow' })
  const v = await until(() => alpha.events.find(e => e.method === 'notifications/claude/channel/permission'), 'verdict')
  assert.deepEqual(v.params, { request_id: 'abcde', behavior: 'allow' })
  // typing "no fghij" in chat works too
  await api('POST', '/api/messages', { to: 'alpha', body: 'no fghij' })
  await until(() => alpha.events.find(e => e.params?.request_id === 'fghij' && e.params.behavior === 'deny'), 'typed verdict')
})

await step('search_history finds old messages (full-text and substring)', async () => {
  const r = await beta.client.callTool({ name: 'search_history', arguments: { query: 'migration' } })
  assert.match(r.content[0].text, /please run the migrations/)
  assert.match(r.content[0].text, /migrations done/)
  const sub = (await api('GET', '/api/messages?q=deploy')).data
  assert.ok(sub.some(m => m.body.includes('deploying now')))
  const none = await beta.client.callTool({ name: 'search_history', arguments: { query: 'kubernetes' } })
  assert.equal(none.content[0].text, 'no messages found')
})

await step('spawn_session starts claude in tmux with the channel flags, auto-confirming the dev dialog', async () => {
  const r = await alpha.client.callTool({ name: 'spawn_session', arguments: { name: 'gamma', cwd: home, prompt: 'build the thing' } })
  assert.match(r.content[0].text, /started gamma/)
  const screen = await until(async () => {
    const s = await tmux.capture('gamma', 50)
    return s.includes('CONFIRMED') && s
  }, 'auto-confirm', 15000)
  assert.match(screen, /--dangerously-load-development-channels server:session-hub/)
  assert.match(screen, /--mcp-config \S+gamma\.mcp\.json/)
  assert.match(screen, /build the thing/)
  const read = await alpha.client.callTool({ name: 'read_screen', arguments: { name: 'gamma' } })
  assert.match(read.content[0].text, /CONFIRMED/)
  const list = await alpha.client.callTool({ name: 'list_sessions', arguments: {} })
  assert.match(list.content[0].text, /gamma: starting/)
  assert.match(list.content[0].text, /alpha \(you\): online/)
  const mode = fs.statSync(path.join(home, 'sessions', 'gamma.mcp.json')).mode & 0o777
  assert.equal(mode, 0o600)
})

await step('send_keys and stop_session control other sessions; self-control is refused', async () => {
  const self = await alpha.client.callTool({ name: 'stop_session', arguments: { name: 'alpha' } })
  assert.equal(self.isError, true)
  const bad = await api('POST', '/api/sessions/gamma/keys', { keys: ['rm -rf'] })
  assert.equal(bad.status, 400)
  await alpha.client.callTool({ name: 'stop_session', arguments: { name: 'gamma' } })
  assert.equal(await tmux.isAlive('gamma'), false)
})

ui.abort()
await alpha?.client.close()
await beta?.client.close()
await tmux.kill('gamma').catch(() => {})
await db.pool.end()
console.log(`\n${results.filter(r => r.startsWith('ok')).length}/${results.length} passed`)
fs.rmSync(home, { recursive: true, force: true })
process.exit(process.exitCode || 0)
