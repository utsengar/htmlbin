-- Connectors (MCP servers a page may read through) and git access to drops.
--
-- Additive only. Code deployed before this runs keeps working, so apply it
-- BEFORE merging the change that uses it.
--
-- Apply locally:  npm run db:migrate:local
-- Apply to prod:  npm run db:migrate:remote

-- One MCP server the account's owner has approved. `tools` is the exact list
-- they ticked; nothing else can be called. Sign-in tokens are encrypted
-- (AES-GCM) and tied to this owner, name and URL. Never returned.
CREATE TABLE IF NOT EXISTS connectors (
  user_id        TEXT NOT NULL,
  name           TEXT NOT NULL,
  url            TEXT NOT NULL,
  auth           TEXT NOT NULL, -- JSON: {type: oauth|key|none, ...}
  tools          TEXT NOT NULL, -- JSON: McpTool[]
  status         TEXT NOT NULL, -- active | needs_reconnect
  iv             TEXT,
  ciphertext     TEXT,
  expires_at     INTEGER,       -- access token expiry, when known
  refresh_until  INTEGER NOT NULL DEFAULT 0, -- lock: one renewal at a time
  daily_limit    INTEGER NOT NULL,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (user_id, name)
);

-- A one-time browser page where the owner connects a server or pastes a key.
-- Holds an encrypted, half-finished sign-in for a few minutes.
CREATE TABLE IF NOT EXISTS connect_requests (
  code_hash   TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  kind        TEXT NOT NULL, -- connector | key
  config      TEXT NOT NULL,
  status      TEXT NOT NULL, -- pending | done | declined
  state_hash  TEXT,          -- set while the owner is at the provider
  iv          TEXT,
  ciphertext  TEXT,
  tools       TEXT,          -- offered for approval after sign-in
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_connect_requests_state ON connect_requests(state_hash);
CREATE INDEX IF NOT EXISTS idx_connect_requests_expires ON connect_requests(expires_at);

-- The git copy of a drop, made on first clone. `version` is the newest drop
-- version that is in the repo and `head` the commit it ended at.
CREATE TABLE IF NOT EXISTS git_repos (
  slug        TEXT PRIMARY KEY,
  repo        TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 0,
  head        TEXT,
  created_at  INTEGER NOT NULL
);
