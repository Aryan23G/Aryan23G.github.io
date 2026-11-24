# session-hub

Talk to all of your Claude Code sessions from a browser or your phone, and let them talk to each other.

- **tmux** runs each Claude Code session. Sessions (or you) can start, watch, type into and stop other sessions.
- **Claude Code channels** push what you type in the web UI straight into the session. Claude doesn't need to poll or call a tool to check for messages; they show up in the session as `<channel source="session-hub" from="user">`.
- **Postgres** keeps every message: you ↔ sessions and session ↔ session. Any session can full-text search that history when it forgets something.
- **Web UI** works on desktop and phone. It shows live chat per session, an "all activity" feed, search, Allow/Deny buttons for tool prompts, and a terminal view with Enter/Esc/arrow keys.

```
 phone / browser ──HTTP+SSE──▶  hub (node, :7878) ──▶ Postgres (messages, sessions)
                                   ▲        │
                         SSE stream│        │tmux new-session / send-keys / capture-pane
                                   │        ▼
                   channel.js (MCP, stdio) ◀── claude  (one per tmux window)
                   • notifications/claude/channel  → pushes your message into the session
                   • tools: send_message, search_history, spawn_session, read_screen, …
```

## Requirements

- Claude Code logged in with a claude.ai account or a Console API key (channels aren't available on Bedrock, Vertex or Foundry). On a Team/Enterprise plan, an admin has to enable channels first.
- Node 20+, tmux 3.0+, Postgres 13+

## Setup

```bash
cd session-hub
npm install
createdb session_hub                      # or point SESSION_HUB_DATABASE_URL at any database
cp .env.example ~/.session-hub/config.env # optional: edit DB URL, port, etc.
npm link                                  # optional: puts `session-hub` on your PATH

session-hub serve                         # prints the URL and your login token
```

Open the URL and paste the token. The tables are created automatically.

### Start your main session

In the terminal where you normally work, run:

```bash
session-hub here main          # same as `claude`, plus the hub channel
```

It's just Claude Code, connected to the hub. From your phone you can now message `main`. You can also tell it to "spin up a session in ~/code/api to fix the failing tests and report back". `main` uses `spawn_session`, the new session gets a tmux window, and its reports land in your web UI.

More ways to start sessions:

```bash
session-hub spawn api --cwd ~/code/api --prompt "run the tests and fix failures"
session-hub attach api        # take over its terminal (Ctrl-b d to detach)
session-hub ls | send <name> <msg> | log [name] | search <query> | stop <name>
```

Or use **+ New session** in the web UI.

### Reaching it from your phone

The hub listens on `127.0.0.1` by default. The easy, safe way to reach it from a phone is [Tailscale](https://tailscale.com): `tailscale serve --bg 7878` gives you an HTTPS URL that only your devices can open. If you bind to `0.0.0.0` instead, put it behind HTTPS. The token is the only thing between the internet and your shell.

## What each session can do

Every session gets these MCP tools:

| tool | what it does | pre-approved |
|---|---|---|
| `send_message(to, text)` | message `user` (you) or another session | ✓ |
| `search_history(query, session?)` | Postgres full-text search over all messages | ✓ |
| `recent_messages(session?)` | catch up after a restart | ✓ |
| `list_sessions()` | which sessions exist / are online | ✓ |
| `read_screen(name)` | capture another session's terminal | ✓ |
| `spawn_session(name, cwd, prompt)` | start a new session in tmux | asks |
| `send_keys(name, text/keys)` | type into another session (e.g. answer its menu) | asks |
| `stop_session(name)` | kill another session's tmux window | asks |

The channel's instructions tell Claude that you may be on your phone and can't see the terminal, so it replies with `send_message`. They also tell it to search history before asking you something it might already know.

**Permission relay:** when a session hits a tool-use prompt (Bash, Edit, …), the prompt also shows in the web UI with **Allow / Deny**. Typing `yes abcde` in chat does the same. Whichever answer arrives first wins: the web or the terminal. Set `SESSION_HUB_PERMISSION_RELAY=0` to turn this off.

**Offline delivery:** messages to a session that isn't running are stored and delivered the next time it connects.

## Things to know

- Custom channels are a research preview. They need `--dangerously-load-development-channels`, which shows a confirmation screen on launch, and the hub presses through it for spawned sessions (`SESSION_HUB_AUTO_CONFIRM=0` to disable). With `session-hub here` you answer it yourself, once per launch.
- Claude Code prints `server:session-hub · no MCP server configured with that name` at startup because the server comes from `--mcp-config`. You can ignore it; delivery works (tested on Claude Code 2.1.331).
- The first time Claude runs in a new folder it asks whether you trust it, and the default answer is **No, exit**. Answer it from the web UI's **Terminal** tab (↓ then Enter) or with `session-hub attach`. The hub never auto-accepts folder trust.
- Your token lives in `~/.session-hub/token`. Per-session MCP configs, `~/.session-hub/sessions/*.mcp.json`, contain it and are written `0600`.

## Database

Two tables (`db/schema.sql`):

- `messages(id, sender, recipient, body, kind, meta, delivered_at, created_at, search tsvector)` with a GIN index. `kind` is `chat`, `permission_request`, `permission_verdict` or `system`, and the human is always `user`.
- `sessions(name, cwd, description, created_at, last_seen)`

Query it directly any time, for example:

```sql
SELECT created_at, sender, recipient, left(body, 120)
FROM messages WHERE search @@ websearch_to_tsquery('english', '"rate limit" redis')
ORDER BY id DESC;
```

## Tests

```bash
createdb session_hub_test
SESSION_HUB_DATABASE_URL=postgres:///session_hub_test npm test
```

The smoke test runs the real hub, Postgres and tmux. An MCP client stands in for Claude Code to check push delivery, replies, offline queueing, session-to-session messages, permission relay, search, and spawning with a fake `claude`. It wipes the tables in the database you point it at.
