-- session-hub schema. Safe to run repeatedly (the hub runs it on every start).

CREATE TABLE IF NOT EXISTS sessions (
  name        text PRIMARY KEY,
  cwd         text,
  description text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_seen   timestamptz
);

-- Every message between you and a session, and between sessions.
-- The human is always the participant named 'user'.
CREATE TABLE IF NOT EXISTS messages (
  id           bigserial PRIMARY KEY,
  sender       text NOT NULL,
  recipient    text NOT NULL,
  body         text NOT NULL,
  -- chat | permission_request | permission_verdict | system
  kind         text NOT NULL DEFAULT 'chat',
  meta         jsonb NOT NULL DEFAULT '{}'::jsonb,
  delivered_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  search       tsvector GENERATED ALWAYS AS (to_tsvector('english', body)) STORED
);

CREATE INDEX IF NOT EXISTS messages_search_idx      ON messages USING gin (search);
CREATE INDEX IF NOT EXISTS messages_sender_idx      ON messages (sender, id);
CREATE INDEX IF NOT EXISTS messages_recipient_idx   ON messages (recipient, id);
CREATE INDEX IF NOT EXISTS messages_undelivered_idx ON messages (recipient, id) WHERE delivered_at IS NULL;
