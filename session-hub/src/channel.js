#!/usr/bin/env node
// Claude Code channel for session-hub.
//
// Claude Code spawns this over stdio (see writeMcpConfig in config.js). It
// holds an SSE stream open to the hub and turns every message addressed to
// this session into a `notifications/claude/channel` event, so messages you
// type in the web UI land in the session without Claude polling for them.
// It also gives Claude tools to reply, message other sessions, search the
// permanent history, and start/inspect/control other sessions via tmux.

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'

const NAME = process.env.SESSION_HUB_NAME
const URL_ = (process.env.SESSION_HUB_URL || 'http://127.0.0.1:7878').replace(/\/$/, '')
const TOKEN = process.env.SESSION_HUB_TOKEN
const RELAY = process.env.SESSION_HUB_PERMISSION_RELAY !== '0'
const log = (...a) => console.error('[session-hub channel]', ...a)

if (!NAME || !TOKEN) {
  log('SESSION_HUB_NAME and SESSION_HUB_TOKEN must be set')
  process.exit(1)
}

async function hub(method, path, body) {
  const res = await fetch(URL_ + path, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `hub ${res.status}`)
  return data
}

const experimental = { 'claude/channel': {} }
if (RELAY) experimental['claude/channel/permission'] = {}

const mcp = new Server(
  { name: 'session-hub', version: '0.1.0' },
  {
    capabilities: { experimental, tools: {} },
    instructions: [
      `You are the Claude Code session named "${NAME}" on session-hub, a hub that connects several Claude Code sessions to each other and to the user's web/phone UI. Every message is stored permanently in Postgres.`,
      `Messages arrive as <channel source="session-hub" from="..." msg_id="...">. from="user" is the human typing in the web UI, often on a phone, who CANNOT see your terminal. Any other from value is another Claude session.`,
      `Answer with the send_message tool, passing to=<the from attribute>. For anything from the user, always send your answer, or a short summary of what you did, back with send_message, because terminal output never reaches them. For long tasks, send a quick acknowledgement first and a summary when done.`,
      `When you are missing context ("what did we decide about X", "what was that command"), call search_history before asking the user. To delegate work, use list_sessions, spawn_session and send_message; use read_screen to see what another session is doing or whether it is stuck on a prompt.`,
    ].join('\n'),
  },
)

// ---- tools -------------------------------------------------------------------

const TOOLS = [
  {
    name: 'send_message',
    description: 'Send a message to the user (to="user", shows in their web/phone UI) or to another session by name. Use this to reply to every <channel> message.',
    schema: z.object({ to: z.string(), text: z.string().min(1) }),
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: '"user" or a session name (the from attribute of the message you are answering)' },
        text: { type: 'string', description: 'Message body. Markdown is fine.' },
      },
      required: ['to', 'text'],
    },
    run: async ({ to, text }) => {
      const r = await hub('POST', '/api/messages', { from: NAME, to, body: text })
      return r.queued ? `queued: ${to} is offline and will get it when it reconnects` : 'sent'
    },
  },
  {
    name: 'search_history',
    description: 'Full-text search over every message ever exchanged between the user and all sessions (and between sessions). Supports "exact phrases", OR, and -exclusions. Use when you have forgotten something.',
    schema: z.object({ query: z.string().min(1), session: z.string().optional(), limit: z.number().int().positive().max(200).optional() }),
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        session: { type: 'string', description: 'Only messages sent by or to this session (or "user")' },
        limit: { type: 'number', description: 'Max results, default 30' },
      },
      required: ['query'],
    },
    run: async ({ query, session, limit = 30 }) => formatMessages(await hub('GET', `/api/messages?${qs({ q: query, session, limit })}`)),
  },
  {
    name: 'recent_messages',
    description: 'Read the most recent messages, optionally for one session. Good for catching up after a restart.',
    schema: z.object({ session: z.string().optional(), limit: z.number().int().positive().max(200).optional(), before_id: z.number().int().optional() }),
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'Defaults to this session' },
        limit: { type: 'number', description: 'Default 30' },
        before_id: { type: 'number', description: 'Page back from this message id' },
      },
    },
    run: async ({ session = NAME, limit = 30, before_id }) =>
      formatMessages(await hub('GET', `/api/messages?${qs({ session, limit, before: before_id })}`)),
  },
  {
    name: 'list_sessions',
    description: 'List known sessions with their working directory, whether their tmux process is running, and whether their channel is connected.',
    schema: z.object({}),
    inputSchema: { type: 'object', properties: {} },
    run: async () => (await hub('GET', '/api/sessions')).map(s =>
      `${s.name}${s.name === NAME ? ' (you)' : ''}: ${s.online ? 'online' : s.tmux ? 'starting/not connected' : 'stopped'}` +
      `${s.cwd ? `, cwd ${s.cwd}` : ''}${s.description ? `, ${s.description}` : ''}`).join('\n') || 'no sessions',
  },
  {
    name: 'spawn_session',
    description: 'Start a new Claude Code session in a detached tmux window, connected to the hub. Optionally give it a first prompt. It can then be messaged with send_message.',
    schema: z.object({ name: z.string(), cwd: z.string().optional(), prompt: z.string().optional(), description: z.string().optional() }),
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'lowercase letters, digits, - and _' },
        cwd: { type: 'string', description: 'Working directory (default: home). ~ is expanded.' },
        prompt: { type: 'string', description: 'Initial task for the new session' },
        description: { type: 'string', description: 'One line on what this session is for' },
      },
      required: ['name'],
    },
    run: async args => {
      const r = await hub('POST', `/api/channel/${NAME}/spawn`, args)
      return `started ${r.name} in ${r.cwd} (tmux: ${r.tmux}). It will show online once Claude has booted.`
    },
  },
  {
    name: 'read_screen',
    description: "Capture another session's terminal (tmux pane) to see what it is doing or whether it is waiting on a prompt.",
    schema: z.object({ name: z.string(), lines: z.number().int().positive().max(2000).optional() }),
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, lines: { type: 'number', description: 'Scrollback lines, default 80' } },
      required: ['name'],
    },
    run: async ({ name, lines = 80 }) => (await hub('GET', `/api/sessions/${name}/screen?lines=${lines}`)).screen,
  },
  {
    name: 'send_keys',
    description: "Type into another session's terminal: literal text and/or keys (Enter, Escape, Up, Down, Tab, 1-9, y, n, C-c). Use to answer a menu or interrupt; use send_message for normal conversation.",
    schema: z.object({ name: z.string(), text: z.string().optional(), keys: z.array(z.string()).optional() }),
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        text: { type: 'string' },
        keys: { type: 'array', items: { type: 'string' } },
      },
      required: ['name'],
    },
    run: async ({ name, text, keys }) => {
      if (name === NAME) throw new Error('refusing to send keys to yourself')
      await hub('POST', `/api/sessions/${name}/keys`, { text, keys })
      return 'ok'
    },
  },
  {
    name: 'stop_session',
    description: 'Kill another session\'s tmux window. Its message history is kept.',
    schema: z.object({ name: z.string() }),
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    run: async ({ name }) => {
      if (name === NAME) throw new Error('refusing to stop yourself')
      await hub('DELETE', `/api/sessions/${name}`)
      return `stopped ${name}`
    },
  },
]

function qs(o) {
  return new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== '')).toString()
}

function formatMessages(rows) {
  if (!rows.length) return 'no messages found'
  return rows.map(m => `#${m.id} ${new Date(m.created_at).toISOString().slice(0, 16).replace('T', ' ')} ${m.sender} → ${m.recipient}` +
    `${m.kind === 'chat' ? '' : ` [${m.kind}]`}:\n${m.body}`).join('\n\n')
}

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
}))

mcp.setRequestHandler(CallToolRequestSchema, async req => {
  const tool = TOOLS.find(t => t.name === req.params.name)
  if (!tool) throw new Error(`unknown tool: ${req.params.name}`)
  try {
    const text = await tool.run(tool.schema.parse(req.params.arguments ?? {}))
    return { content: [{ type: 'text', text: String(text) }] }
  } catch (err) {
    return { content: [{ type: 'text', text: `error: ${err.message}` }], isError: true }
  }
})

// ---- permission relay: Claude Code asks, we forward to the web UI --------------

if (RELAY) {
  const PermissionRequest = z.object({
    method: z.literal('notifications/claude/channel/permission_request'),
    params: z.object({ request_id: z.string(), tool_name: z.string(), description: z.string(), input_preview: z.string() }),
  })
  mcp.setNotificationHandler(PermissionRequest, async ({ params }) => {
    await hub('POST', `/api/channel/${NAME}/permission_request`, params).catch(e => log('permission relay failed:', e.message))
  })
}

// ---- inbound: hub SSE stream -> channel notifications ---------------------------

const seen = new Set()

async function deliver(msg) {
  if (seen.has(msg.id)) return
  seen.add(msg.id)
  await mcp.notification({
    method: 'notifications/claude/channel',
    params: {
      content: msg.body,
      // meta keys must be [A-Za-z0-9_] or Claude Code drops them
      meta: { from: msg.sender, msg_id: String(msg.id), kind: msg.kind, sent_at: new Date(msg.created_at).toISOString() },
    },
  })
  await hub('POST', `/api/channel/${NAME}/ack`, { ids: [msg.id] }).catch(e => log('ack failed:', e.message))
}

async function handleEvent(event, data) {
  if (event === 'message') return deliver(JSON.parse(data))
  if (event === 'permission') {
    const { request_id, behavior } = JSON.parse(data)
    return mcp.notification({ method: 'notifications/claude/channel/permission', params: { request_id, behavior } })
  }
}

async function streamLoop() {
  let backoff = 1000
  for (;;) {
    try {
      const res = await fetch(`${URL_}/api/channel/${NAME}/stream?${qs({ cwd: process.cwd() })}`, {
        headers: { authorization: `Bearer ${TOKEN}`, accept: 'text/event-stream' },
      })
      if (!res.ok || !res.body) throw new Error(`stream ${res.status}`)
      log(`connected to ${URL_} as ${NAME}`)
      backoff = 1000
      const decoder = new TextDecoder()
      let buf = ''
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true })
        let i
        while ((i = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, i)
          buf = buf.slice(i + 2)
          let event = 'message', data = ''
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim()
            else if (line.startsWith('data:')) data += line.slice(5).trim()
          }
          if (data) await handleEvent(event, data).catch(e => log('event failed:', e.message))
        }
      }
      throw new Error('stream closed')
    } catch (err) {
      log(`${err.message}; reconnecting in ${backoff / 1000}s`)
      await new Promise(r => setTimeout(r, backoff))
      backoff = Math.min(backoff * 2, 30_000)
    }
  }
}

await mcp.connect(new StdioServerTransport())
streamLoop()
