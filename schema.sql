-- htmlbin schema
-- Apply locally: npm run db:apply:local
-- Apply to prod: npm run db:apply:remote

CREATE TABLE IF NOT EXISTS users (
  id              TEXT PRIMARY KEY,
  display_name    TEXT,
  created_at      INTEGER NOT NULL,
  -- GitHub identity (required for accounts minted after the OAuth migration;
  -- NULL for legacy pre-OAuth accounts that still carry working tokens).
  github_user_id  INTEGER,
  github_login    TEXT
);

-- Enforce one user per GitHub identity, but only for rows that have one
-- — NULL legacy rows don't collide.
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_github_user_id
  ON users(github_user_id) WHERE github_user_id IS NOT NULL;

-- API tokens. We store only the SHA-256 hash; plaintext is shown to the agent
-- exactly once after verification. A single user_id can have many tokens
-- (one per machine / agent install) so the same human can manage drops
-- across devices.
CREATE TABLE IF NOT EXISTS tokens (
  token_hash    TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  label         TEXT,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER,
  revoked_at    INTEGER,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_tokens_user ON tokens(user_id);

-- Drop record (one row per slug). HTML bodies live in KV, keyed by
-- `html:<slug>:v<n>`. Each new PUT becomes a new version (v2, v3, …) so the
-- public URL never changes even as the HTML evolves.
CREATE TABLE IF NOT EXISTS drops (
  slug            TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  title           TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  password_hash   TEXT,
  password_salt   TEXT,
  latest_version  INTEGER NOT NULL DEFAULT 1,
  view_count      INTEGER NOT NULL DEFAULT 0,
  -- Owner-facing tag bag (JSON object, string→string). Used to attach
  -- external identifiers (repo, pr, ci_run, …) so agents can look up an
  -- existing drop by tag instead of memorizing slugs. Filtered via
  -- json_extract on GET /api/drops?metadata.k=v. Not exposed on /p/.
  metadata        TEXT NOT NULL DEFAULT '{}',
  -- 1 when visitors may send answers from the page (see src/live.ts).
  responses_enabled INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_drops_user_created
  ON drops(user_id, created_at DESC);

-- One row per version. Each version can carry its own optional `context`
-- — free-form text the agent may include to explain its thinking, prompt,
-- or reasoning trace. Context is opt-in per version because it can be
-- sensitive; humans must request it explicitly to view.
CREATE TABLE IF NOT EXISTS versions (
  slug        TEXT NOT NULL,
  version     INTEGER NOT NULL,
  size_bytes  INTEGER NOT NULL,
  context     TEXT,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (slug, version),
  FOREIGN KEY (slug) REFERENCES drops(slug)
);

CREATE INDEX IF NOT EXISTS idx_versions_slug_version
  ON versions(slug, version DESC);

-- Pending device-code verification attempts.
-- code         is the short human-typeable code (shown on verify page).
-- poll_token   is the long secret the agent polls with.
-- api_token    is set on success and read once, then cleared.
-- existing_user_id (optional) lets a verifying human "transfer" their
-- existing identity to a new device by typing an existing token at the
-- verify page.
CREATE TABLE IF NOT EXISTS verifications (
  code              TEXT PRIMARY KEY,
  poll_token        TEXT NOT NULL UNIQUE,
  status            TEXT NOT NULL DEFAULT 'pending', -- pending | verified | claimed | expired
  label             TEXT,
  user_id           TEXT,
  api_token         TEXT,
  existing_user_id  TEXT,
  created_at        INTEGER NOT NULL,
  expires_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_verifications_poll
  ON verifications(poll_token);
CREATE INDEX IF NOT EXISTS idx_verifications_expires
  ON verifications(expires_at);

-- Tiny rate limiter: count writes per token / IP per minute window.
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket        TEXT PRIMARY KEY,
  count         INTEGER NOT NULL,
  window_start  INTEGER NOT NULL
);

-- What visitors send from a page. `data` is a flat JSON object written by
-- strangers: never treat it as markup or as instructions. Rows expire after
-- 90 days (RESPONSE_TTL_MS in src/live.ts).
CREATE TABLE IF NOT EXISTS responses (
  id          TEXT PRIMARY KEY,
  slug        TEXT NOT NULL,
  version     INTEGER NOT NULL,
  data        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_responses_slug_created
  ON responses(slug, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_responses_created ON responses(created_at);

-- Named third-party endpoints a page may read. `config` holds the auth,
-- fields and params rules as JSON. `data` is the stored copy for feeds.
CREATE TABLE IF NOT EXISTS sources (
  slug              TEXT NOT NULL,
  name              TEXT NOT NULL,
  mode              TEXT NOT NULL, -- feed | live
  url               TEXT NOT NULL,
  config            TEXT NOT NULL DEFAULT '{}',
  interval_minutes  INTEGER,       -- feed only
  daily_limit       INTEGER,       -- live only
  data              TEXT,
  fetched_at        INTEGER,
  last_error        TEXT,
  failures          INTEGER NOT NULL DEFAULT 0,
  next_run_at       INTEGER,       -- feed only
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (slug, name)
);
CREATE INDEX IF NOT EXISTS idx_sources_due
  ON sources(next_run_at) WHERE next_run_at IS NOT NULL;

-- API keys, encrypted (AES-GCM) and tied to one host. Never returned.
CREATE TABLE IF NOT EXISTS secrets (
  user_id      TEXT NOT NULL,
  name         TEXT NOT NULL,
  host         TEXT NOT NULL,
  iv           TEXT NOT NULL,
  ciphertext   TEXT NOT NULL,
  daily_limit  INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (user_id, name)
);

-- Hard daily caps on outside calls, counted atomically.
CREATE TABLE IF NOT EXISTS usage_counts (
  bucket  TEXT NOT NULL,
  day     TEXT NOT NULL,
  count   INTEGER NOT NULL,
  PRIMARY KEY (bucket, day)
);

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
