import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { config, claudeCommand } from './config.js'

const run = promisify(execFile)
const sleep = ms => new Promise(r => setTimeout(r, ms))
export const target = name => `${config.tmuxPrefix}${name}`
// "=name:" makes tmux match the session name exactly and address its active pane.
const pane = name => `=${target(name)}:`

async function tmux(...args) {
  const { stdout } = await run('tmux', args, { maxBuffer: 8 * 1024 * 1024 })
  return stdout
}

/** Names (without prefix) of hub-managed tmux sessions that are running. */
export async function alive() {
  try {
    const out = await tmux('list-sessions', '-F', '#{session_name}')
    return new Set(out.split('\n')
      .filter(s => s.startsWith(config.tmuxPrefix))
      .map(s => s.slice(config.tmuxPrefix.length)))
  } catch {
    return new Set() // no tmux server running
  }
}

export async function isAlive(name) {
  try { await tmux('has-session', '-t', `=${target(name)}`); return true } catch { return false }
}

export async function spawn({ name, cwd, prompt, extraArgs }) {
  if (await isAlive(name)) throw new Error(`tmux session ${target(name)} already exists`)
  const cmd = claudeCommand(name, { prompt, extraArgs })
  // tmux >= 3.0 execs multiple command args directly, so no shell quoting.
  await tmux('new-session', '-d', '-s', target(name), '-x', '220', '-y', '50',
    '-c', cwd, '-e', `SESSION_HUB_NAME=${name}`, ...cmd)
  if (config.autoConfirm) confirmDevChannelDialog(name).catch(() => {})
}

export async function kill(name) {
  await tmux('kill-session', '-t', `=${target(name)}`)
}

export async function capture(name, lines = 120) {
  const n = Math.min(Number(lines) || 120, 3000)
  return tmux('capture-pane', '-p', '-J', '-t', pane(name), '-S', `-${n}`)
}

const KEY_RE = /^(Enter|Escape|Up|Down|Left|Right|Tab|BTab|BSpace|Space|C-[a-z]|[0-9]|y|n)$/

/** Type literal text and/or press named keys (Enter, Escape, Up, 1, C-c, ...). */
export async function sendKeys(name, { keys = [], text } = {}) {
  if (text) await tmux('send-keys', '-t', pane(name), '-l', text)
  for (const k of keys) {
    if (!KEY_RE.test(k)) throw Object.assign(new Error(`key not allowed: ${k}`), { status: 400 })
    await tmux('send-keys', '-t', pane(name), k)
  }
}

/**
 * --dangerously-load-development-channels opens a confirmation screen on
 * launch. Watch the pane, put the cursor on "I am using this for local
 * development" and press Enter. Gives up after ~30s (the web UI's Terminal
 * tab can always be used to answer by hand).
 */
async function confirmDevChannelDialog(name) {
  const PHRASE = /I am using this for local development/i
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    if (!(await isAlive(name))) return
    const line = (await capture(name, 60)).split('\n').find(l => PHRASE.test(l))
    if (!line) continue
    if (/^\s*[❯›>]/.test(line)) { // already highlighted
      await sendKeys(name, { keys: ['Enter'] })
      await sleep(1000)
      if (!PHRASE.test(await capture(name, 60))) return
      continue
    }
    await sendKeys(name, { keys: ['Down'] })
  }
}
