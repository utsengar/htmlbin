-- Live pages: visitor responses, outside data sources, and the keys they use.
--
-- Additive only. Code deployed before this runs keeps working, so apply it
-- BEFORE merging the change that uses it.
--
-- Apply locally:  npm run db:migrate:local
-- Apply to prod:  npm run db:migrate:remote

ALTER TABLE drops ADD COLUMN responses_enabled INTEGER NOT NULL DEFAULT 0;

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
