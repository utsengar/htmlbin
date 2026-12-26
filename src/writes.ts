// Statements the write path batches together, so one round trip answers what
// used to take one each. Nothing here runs on its own.

export type Limit = { bucket: string; limit: number; windowMs: number };

const windowStart = (now: number, ms: number) => Math.floor(now / ms) * ms;

export function secondsToNextWindow(now: number, windowMs: number): number {
  return Math.max(1, Math.ceil((windowStart(now, windowMs) + windowMs - now) / 1000));
}

// Count one hit against a fixed-window limit. Returns a row only if the hit is
// allowed; a refused hit writes nothing. Atomic, so simultaneous requests
// can't slip past together. `gate`: count only if that other bucket still has
// room. Put the gated statement before the gate's own hit in the batch.
export function limitHit(
  db: D1Database,
  now: number,
  hit: Limit,
  gate?: Limit
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO rate_limits (bucket, count, window_start)
       SELECT ?1, 1, ?2 WHERE ${gate ? hasRoom("?4", "?5", "?6") : "true"}
       ON CONFLICT(bucket) DO UPDATE SET
         count = CASE WHEN window_start = ?2 THEN count + 1 ELSE 1 END,
         window_start = ?2
       WHERE window_start <> ?2 OR count < ?3
       RETURNING count`
    )
    .bind(
      hit.bucket,
      windowStart(now, hit.windowMs),
      hit.limit,
      ...(gate ? gateBinds(now, gate) : [])
    );
}

const hasRoom = (bucket: string, start: string, limit: string) =>
  `NOT EXISTS (SELECT 1 FROM rate_limits
                WHERE bucket = ${bucket} AND window_start = ${start} AND count >= ${limit})`;
const gateBinds = (now: number, gate: Limit) => [
  gate.bucket,
  windowStart(now, gate.windowMs),
  gate.limit,
];

// Give one update its own version number.
//
// Two simultaneous updates used to compute the same number, write their HTML
// to the same KV key and only then find out in D1 that one had lost, leaving
// the loser's HTML live under the winner's version. So an update takes its
// number before it writes any HTML: one row per number in rate_limits (already
// a table of short-lived rows keyed by name, so no schema change). The next
// number is one past both the latest version and every number still held.
//
// A number is given back only by the transaction that commits it. After an
// error the caller can't tell whether the write is still on its way, so the
// number stays held: a late commit still finds its own HTML, and a late body
// can't land on another update. The cost is a skipped version number if the
// caller retries within HOLD_MS, the same kind of gap a version delete leaves.
const HOLD_MS = 15 * 60_000;
const heldBucket = (slug: string, version: number) => `version:${slug}:${version}`;
// Covers every version:<slug>:<n> row through the index.
const HELD_ROWS = (slug: string) =>
  `bucket > 'version:' || ${slug} || ':' AND bucket < 'version:' || ${slug} || ';'`;

// Returns `count` = the version number. No row if the drop isn't the caller's
// or `gate` (the caller's write limit) has no room.
export function holdNextVersion(
  db: D1Database,
  now: number,
  slug: string,
  userId: string,
  gate: Limit
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO rate_limits (bucket, count, window_start)
       SELECT 'version:' || slug || ':' || n, n, ?2 FROM (
         SELECT slug, 1 + MAX(latest_version, COALESCE(
                  (SELECT MAX(count) FROM rate_limits
                    WHERE ${HELD_ROWS("?1")} AND window_start > ?4), 0)) AS n
           FROM drops
          WHERE slug = ?1 AND user_id = ?3 AND ${hasRoom("?5", "?6", "?7")})
       WHERE true
       ON CONFLICT(bucket) DO UPDATE SET window_start = excluded.window_start
       RETURNING count`
    )
    .bind(slug, now, userId, now - HOLD_MS, ...gateBinds(now, gate));
}

// SQL condition: the caller still holds this number. Binds: bucket, time taken.
export const STILL_HELD = `EXISTS (SELECT 1 FROM rate_limits WHERE bucket = ? AND window_start = ?)`;
export const heldBinds = (slug: string, version: number, takenAt: number) =>
  [heldBucket(slug, version), takenAt] as const;

export function releaseVersion(
  db: D1Database,
  slug: string,
  version: number
): D1PreparedStatement {
  return db
    .prepare(`DELETE FROM rate_limits WHERE bucket = ?`)
    .bind(heldBucket(slug, version));
}

// Remove one version's row and move latest_version back if needed, in one
// transaction, never the last version. The number is held until the body is
// gone, so an update can't reuse the key while it is being deleted.
export function deleteVersionStatements(
  db: D1Database,
  now: number,
  slug: string,
  userId: string,
  version: number
): D1PreparedStatement[] {
  const deletable = `EXISTS (SELECT 1 FROM drops WHERE slug = ?1 AND user_id = ?2)
      AND EXISTS (SELECT 1 FROM versions WHERE slug = ?1 AND version = ?3)
      AND (SELECT COUNT(*) FROM versions WHERE slug = ?1) > 1`;
  return [
    db
      .prepare(
        `INSERT OR REPLACE INTO rate_limits (bucket, count, window_start)
         SELECT 'version:' || ?1 || ':' || CAST(?3 AS INTEGER), ?3, ?4 WHERE ${deletable}`
      )
      .bind(slug, userId, version, now),
    db
      .prepare(`DELETE FROM versions WHERE slug = ?1 AND version = ?3 AND ${deletable}`)
      .bind(slug, userId, version),
    db
      .prepare(
        `UPDATE drops
            SET latest_version = (SELECT MAX(version) FROM versions WHERE slug = ?1),
                updated_at = ?4
          WHERE slug = ?1 AND user_id = ?2 AND latest_version = ?3
            AND NOT EXISTS (SELECT 1 FROM versions WHERE slug = ?1 AND version = ?3)`
      )
      .bind(slug, userId, version, now),
  ];
}

// Bodies left to remove after a drop's rows are gone. `count` is the highest
// version to remove, including numbers held by updates that never committed.
const DELETE_PREFIX = "delete:";
// Long enough that a cleanup still running in its own request is left alone.
const DELETE_GRACE_MS = 60_000;

export function deleteDropStatements(
  db: D1Database,
  now: number,
  slug: string,
  userId: string
): D1PreparedStatement[] {
  const owned = `(SELECT slug FROM drops WHERE slug = ?1 AND user_id = ?2)`;
  return [
    db
      .prepare(
        `INSERT OR REPLACE INTO rate_limits (bucket, count, window_start)
         SELECT '${DELETE_PREFIX}' || slug,
                MAX(latest_version, COALESCE(
                  (SELECT MAX(count) FROM rate_limits WHERE ${HELD_ROWS("?1")}), 0)),
                ?3
           FROM drops WHERE slug = ?1 AND user_id = ?2`
      )
      .bind(slug, userId, now),
    db.prepare(`DELETE FROM rate_limits WHERE ${HELD_ROWS("?1")} AND EXISTS ${owned}`)
      .bind(slug, userId),
    db.prepare(`DELETE FROM versions WHERE slug IN ${owned}`).bind(slug, userId),
    // Live data (migrations/0003). Limited to the owner's drop like the rest,
    // because this runs before the caller is known to own it.
    db.prepare(`DELETE FROM responses WHERE slug IN ${owned}`).bind(slug, userId),
    db.prepare(`DELETE FROM sources WHERE slug IN ${owned}`).bind(slug, userId),
    db.prepare(`DELETE FROM drops WHERE slug = ?1 AND user_id = ?2`).bind(slug, userId),
  ];
}

export function bodiesDeleted(db: D1Database, slug: string): D1PreparedStatement {
  return db
    .prepare(`DELETE FROM rate_limits WHERE bucket = ?`)
    .bind(DELETE_PREFIX + slug);
}

// One earlier delete whose bodies were never all removed, if there is any.
// Every publish, update and delete asks, in a batch it sends anyway.
export function unfinishedDelete(
  db: D1Database,
  now: number
): D1PreparedStatement {
  return db
    .prepare(
      `SELECT substr(bucket, ${DELETE_PREFIX.length + 1}) AS slug, count AS latest
         FROM rate_limits
        WHERE bucket > '${DELETE_PREFIX}' AND bucket < 'delete;' AND window_start < ?
        LIMIT 1`
    )
    .bind(now - DELETE_GRACE_MS);
}

// A slug is taken if a drop has it, or if an old drop's bodies are still going.
export function slugTaken(db: D1Database, slug: string): D1PreparedStatement {
  return db
    .prepare(
      `SELECT 1 FROM drops WHERE slug = ?1
       UNION ALL SELECT 1 FROM rate_limits WHERE bucket = '${DELETE_PREFIX}' || ?1`
    )
    .bind(slug);
}
