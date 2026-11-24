import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const HOME = process.env.SESSION_HUB_HOME || path.join(os.homedir(), '.session-hub')
export const USER = 'user' // the human participant
export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/

fs.mkdirSync(HOME, { recursive: true, mode: 0o700 })

// ~/.session-hub/config.env: KEY=VALUE lines; real env vars win.
const envFile = path.join(HOME, 'config.env')
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2')
  }
}

function loadToken() {
  if (process.env.SESSION_HUB_TOKEN) return process.env.SESSION_HUB_TOKEN
  const file = path.join(HOME, 'token')
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(24).toString('base64url') + '\n', { mode: 0o600 })
  return fs.readFileSync(file, 'utf8').trim()
}

const env = process.env
const port = Number(env.SESSION_HUB_PORT || 7878)

export const config = {
  port,
  host: env.SESSION_HUB_HOST || '127.0.0.1',
  // How channels and the CLI reach the hub (always local).
  url: env.SESSION_HUB_URL || `http://127.0.0.1:${port}`,
  token: loadToken(),
  databaseUrl: env.SESSION_HUB_DATABASE_URL || env.DATABASE_URL || 'postgres://localhost:5432/session_hub',
  tmuxPrefix: env.SESSION_HUB_TMUX_PREFIX || 'hub-',
  claudeBin: env.SESSION_HUB_CLAUDE_BIN || 'claude',
  claudeArgs: (env.SESSION_HUB_CLAUDE_ARGS || '').split(/\s+/).filter(Boolean),
  autoConfirm: env.SESSION_HUB_AUTO_CONFIRM !== '0',
  permissionRelay: env.SESSION_HUB_PERMISSION_RELAY !== '0',
}

// Per-session MCP config so `claude --mcp-config` loads our channel with the
// session's identity baked in (stdio servers don't reliably inherit env).
export function writeMcpConfig(name) {
  const dir = path.join(HOME, 'sessions')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, `${name}.mcp.json`)
  const cfg = {
    mcpServers: {
      'session-hub': {
        command: process.execPath,
        args: [path.join(ROOT, 'src', 'channel.js')],
        env: {
          SESSION_HUB_NAME: name,
          SESSION_HUB_URL: config.url,
          SESSION_HUB_TOKEN: config.token,
          SESSION_HUB_PERMISSION_RELAY: config.permissionRelay ? '1' : '0',
        },
      },
    },
  }
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2), { mode: 0o600 })
  fs.chmodSync(file, 0o600)
  return file
}

// Hub tools that only talk or read; pre-approved so replies don't each need a
// click. spawn_session / send_keys / stop_session still ask.
const SAFE_TOOLS = ['send_message', 'search_history', 'recent_messages', 'list_sessions', 'read_screen']
  .map(t => `mcp__session-hub__${t}`).join(',')

/** argv for an interactive claude with this session's channel loaded. */
export function claudeCommand(name, { prompt, extraArgs = [] } = {}) {
  const args = [
    '--mcp-config', writeMcpConfig(name),
    '--allowedTools', SAFE_TOOLS,
    '--dangerously-load-development-channels', 'server:session-hub',
    ...config.claudeArgs,
    ...extraArgs,
  ]
  // "--" so a variadic flag in claudeArgs can't swallow the prompt.
  if (prompt) args.push('--', prompt)
  return [config.claudeBin, ...args]
}
