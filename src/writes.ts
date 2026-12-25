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
// the loser's HTML live under the winner's version. The claim is made before
// any HTML is written, so each update writes to a key no other update has.
//
// Claims live in rate_limits, which already is a table of short-lived counters
// keyed by name, so this needs no schema change. A claim ends when its
// update commits or fails. One left behind by a crash stops counting after
// CLAIM_TTL_MS; until then the next update skips a number, which is harmless
// (deleting a version leaves the same kind of gap).
const CLAIM_TTL_MS = 60_000;
const claimBucket = (slug: string) => `version:${slug}`;

// Returns `count` = the claimed version. No row if the drop isn't the caller's
// or `gate` (the caller's write limit) has no room.
export function claimVersion(
  db: D1Database,
  now: number,
  slug: string,
  userId: string,
  gate: Limit
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO rate_limits (bucket, count, window_start)
       SELECT ?1, latest_version + 1, ?2 FROM drops
        WHERE slug = ?3 AND user_id = ?4 AND ${hasRoom("?6", "?7", "?8")}
       ON CONFLICT(bucket) DO UPDATE SET
         count = CASE WHEN window_start > ?5
                      THEN MAX(count + 1, excluded.count) ELSE excluded.count END,
         window_start = ?2
       RETURNING count`
    )
    .bind(
      claimBucket(slug), now, slug, userId, now - CLAIM_TTL_MS,
      ...gateBinds(now, gate)
    );
}

// The update committed: drop its claim, unless a later update holds a higher one.
export function finishClaim(
  db: D1Database,
  slug: string,
  version: number
): D1PreparedStatement {
  return db
    .prepare(`DELETE FROM rate_limits WHERE bucket = ? AND count = ?`)
    .bind(claimBucket(slug), version);
}

// The update failed: hand the number back, still covering any earlier update
// that is in flight on a lower one.
export function returnClaim(
  db: D1Database,
  slug: string,
  version: number
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE rate_limits SET count = count - 1 WHERE bucket = ? AND count = ?`
    )
    .bind(claimBucket(slug), version);
}

// Bodies left to remove after a drop's rows are gone, kept in rate_limits for
// the same reason as claims. `count` is the highest version to remove.
const DELETE_PREFIX = "delete:";
// Long enough that a cleanup still running in its own request is left alone.
const DELETE_GRACE_MS = 60_000;

export function noteBodiesToDelete(
  db: D1Database,
  now: number,
  slug: string,
  userId: string
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR REPLACE INTO rate_limits (bucket, count, window_start)
       SELECT ? || slug, latest_version, ? FROM drops WHERE slug = ? AND user_id = ?`
    )
    .bind(DELETE_PREFIX, now, slug, userId);
}

export function bodiesDeleted(db: D1Database, slug: string): D1PreparedStatement {
  return db
    .prepare(`DELETE FROM rate_limits WHERE bucket = ?`)
    .bind(DELETE_PREFIX + slug);
}

// One earlier delete whose bodies were never all removed, if there is any.
export function unfinishedDelete(
  db: D1Database,
  now: number
): D1PreparedStatement {
  return db
    .prepare(
      `SELECT substr(bucket, ?) AS slug, count AS latest FROM rate_limits
        WHERE bucket > ? AND bucket < ? AND window_start < ? LIMIT 1`
    )
    .bind(
      DELETE_PREFIX.length + 1, DELETE_PREFIX, "delete;", now - DELETE_GRACE_MS
    );
}
