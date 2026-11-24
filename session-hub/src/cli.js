#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { NAME_RE, claudeCommand, config } from './config.js'

const HELP = `session-hub: talk to many Claude Code sessions from your browser or phone

  session-hub serve                         start the hub + web UI
  session-hub here <name> [claude args]     run Claude in THIS terminal, connected to the hub
                                            (use this for your main "orchestrator" session)
  session-hub spawn <name> [--cwd DIR] [--prompt TEXT] [--desc TEXT]
                                            start a session in a detached tmux window
  session-hub ls                            list sessions
  session-hub send <name> <message...>      message a session as the user
  session-hub log [name] [-n 30]            recent messages
  session-hub search <query...>             search all history
  session-hub attach <name>                 attach your terminal to a session's tmux window
  session-hub stop <name>                   kill a session's tmux window
  session-hub url                           print the web UI URL and login token
`

async function api(method, path, body) {
  let res
  try {
    res = await fetch(config.url + path, {
      method,
      headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
  } catch {
    die(`cannot reach the hub at ${config.url}. Is \`session-hub serve\` running?`)
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) die(data.error || `HTTP ${res.status}`)
  return data
}

function die(msg) { console.error(msg); process.exit(1) }

function flags(args) {
  const out = { _: [] }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a.startsWith('--')) out[a.slice(2)] = args[++i]
    else if (a === '-n') out.n = args[++i]
    else out._.push(a)
  }
  return out
}

function printMessages(rows) {
  for (const m of rows) {
    const t = new Date(m.created_at).toLocaleString()
    console.log(`\x1b[2m#${m.id} ${t}\x1b[0m \x1b[1m${m.sender} → ${m.recipient}\x1b[0m${m.kind === 'chat' ? '' : ` [${m.kind}]`}`)
    console.log(m.body + '\n')
  }
}

const [cmd, ...rest] = process.argv.slice(2)

switch (cmd) {
  case 'serve': {
    const { start } = await import('./hub.js')
    await start()
    console.log(`log in at ${config.url}/ with token: ${config.token}`)
    break
  }
  case 'here': {
    const [name, ...claudeArgs] = rest
    if (!NAME_RE.test(name || '')) die('usage: session-hub here <name> [claude args]')
    const [bin, ...args] = claudeCommand(name, { extraArgs: claudeArgs })
    const r = spawnSync(bin, args, { stdio: 'inherit', env: { ...process.env, SESSION_HUB_NAME: name } })
    process.exit(r.status ?? 1)
  }
  case 'spawn': {
    const f = flags(rest)
    const name = f._[0]
    if (!name) die('usage: session-hub spawn <name> [--cwd DIR] [--prompt TEXT]')
    const r = await api('POST', '/api/sessions', { name, cwd: f.cwd || process.cwd(), prompt: f.prompt, description: f.desc })
    console.log(`started ${r.name} in ${r.cwd}. Attach with: tmux attach -t ${r.tmux}`)
    break
  }
  case 'ls': {
    for (const s of await api('GET', '/api/sessions')) {
      const state = s.online ? '\x1b[32monline\x1b[0m' : s.tmux ? '\x1b[33mstarting\x1b[0m' : '\x1b[2mstopped\x1b[0m'
      console.log(`${s.name.padEnd(20)} ${state.padEnd(18)} ${s.cwd || ''}`)
    }
    break
  }
  case 'send': {
    const [to, ...words] = rest
    if (!to || !words.length) die('usage: session-hub send <name> <message>')
    const r = await api('POST', '/api/messages', { to, body: words.join(' ') })
    console.log(r.queued ? `queued (${to} is offline)` : 'sent')
    break
  }
  case 'log': {
    const f = flags(rest)
    printMessages(await api('GET', `/api/messages?${new URLSearchParams({ ...(f._[0] ? { session: f._[0] } : {}), limit: f.n || 30 })}`))
    break
  }
  case 'search': {
    if (!rest.length) die('usage: session-hub search <query>')
    printMessages(await api('GET', `/api/messages?${new URLSearchParams({ q: rest.join(' '), limit: 50 })}`))
    break
  }
  case 'attach': {
    if (!rest[0]) die('usage: session-hub attach <name>')
    process.exit(spawnSync('tmux', ['attach', '-t', `=${config.tmuxPrefix}${rest[0]}`], { stdio: 'inherit' }).status ?? 1)
  }
  case 'stop': {
    if (!rest[0]) die('usage: session-hub stop <name>')
    await api('DELETE', `/api/sessions/${rest[0]}`)
    console.log(`stopped ${rest[0]}`)
    break
  }
  case 'url':
    console.log(`${config.url}/\ntoken: ${config.token}`)
    break
  default:
    console.log(HELP)
    process.exit(cmd && cmd !== 'help' && cmd !== '--help' ? 1 : 0)
}
