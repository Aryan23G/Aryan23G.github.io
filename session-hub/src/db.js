import fs from 'node:fs'
import path from 'node:path'
import pg from 'pg'
import { ROOT, config } from './config.js'

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 })

export async function migrate() {
  await pool.query(fs.readFileSync(path.join(ROOT, 'db', 'schema.sql'), 'utf8'))
}

const COLS = 'id, sender, recipient, body, kind, meta, delivered_at, created_at'

export async function insertMessage({ sender, recipient, body, kind = 'chat', meta = {}, delivered = false }) {
  const { rows } = await pool.query(
    `INSERT INTO messages (sender, recipient, body, kind, meta, delivered_at)
     VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::boolean THEN now() END) RETURNING ${COLS}`,
    [sender, recipient, body, kind, meta, delivered],
  )
  return rows[0]
}

export async function markDelivered(recipient, ids) {
  if (!ids.length) return
  await pool.query(
    'UPDATE messages SET delivered_at = now() WHERE recipient = $1 AND id = ANY($2::bigint[]) AND delivered_at IS NULL',
    [recipient, ids],
  )
}

export async function undelivered(recipient) {
  const { rows } = await pool.query(
    `SELECT ${COLS} FROM messages WHERE recipient = $1 AND delivered_at IS NULL ORDER BY id`,
    [recipient],
  )
  return rows
}

/**
 * List or search messages, returned oldest-first.
 * session: only messages sent by or to this participant.
 * q: full-text (websearch syntax: "exact phrase", -exclude, or) with a substring fallback.
 * before: id cursor for paging further back (newest page before it).
 * after: id cursor for paging forward (oldest page after it).
 */
export async function listMessages({ session, q, limit = 100, before, after } = {}) {
  const where = []
  const params = []
  const p = v => (params.push(v), `$${params.length}`)
  if (session) { const s = p(session); where.push(`(sender = ${s} OR recipient = ${s})`) }
  if (before) where.push(`id < ${p(Number(before))}`)
  if (after) where.push(`id > ${p(Number(after))}`)
  if (q) {
    const t = p(q)
    where.push(`(search @@ websearch_to_tsquery('english', ${t}) OR body ILIKE '%' || ${t} || '%')`)
  }
  const forward = after && !before
  const sql = `SELECT ${COLS} FROM messages ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY id ${forward ? 'ASC' : 'DESC'} LIMIT ${p(Math.min(Number(limit) || 100, 500))}`
  const { rows } = await pool.query(sql, params)
  return forward ? rows : rows.reverse()
}

export async function upsertSession({ name, cwd, description }) {
  const { rows } = await pool.query(
    `INSERT INTO sessions (name, cwd, description, last_seen) VALUES ($1, $2, $3, now())
     ON CONFLICT (name) DO UPDATE SET
       cwd = COALESCE(EXCLUDED.cwd, sessions.cwd),
       description = COALESCE(EXCLUDED.description, sessions.description),
       last_seen = now()
     RETURNING *`,
    [name, cwd ?? null, description ?? null],
  )
  return rows[0]
}

export async function touchSession(name) {
  await pool.query('UPDATE sessions SET last_seen = now() WHERE name = $1', [name])
}

export async function listSessions() {
  const { rows } = await pool.query(
    `SELECT s.*,
            (SELECT max(id) FROM messages m WHERE m.sender = s.name OR m.recipient = s.name) AS last_message_id
     FROM sessions s ORDER BY s.last_seen DESC NULLS LAST, s.name`,
  )
  return rows
}

export async function deleteSession(name) {
  await pool.query('DELETE FROM sessions WHERE name = $1', [name])
}
