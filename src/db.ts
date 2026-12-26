import type {
  Bindings,
  Drop,
  User,
  Version,
  VersionSummary,
} from "./types";

export async function getUserByTokenHash(
  db: D1Database,
  tokenHash: string
): Promise<(User & { token_last_used_at: number | null }) | null> {
  const row = await db
    .prepare(
      `SELECT u.id, u.display_name, u.created_at,
              u.github_user_id, u.github_login, u.email,
              t.last_used_at AS token_last_used_at
         FROM tokens t
         JOIN users u ON u.id = t.user_id
        WHERE t.token_hash = ? AND t.revoked_at IS NULL`
    )
    .bind(tokenHash)
    .first<User & { token_last_used_at: number | null }>();
  return row ?? null;
}

export async function getUserByGitHubId(
  db: D1Database,
  githubUserId: number
): Promise<User | null> {
  const row = await db
    .prepare(
      `SELECT id, display_name, created_at, github_user_id, github_login, email
         FROM users WHERE github_user_id = ?`
    )
    .bind(githubUserId)
    .first<User>();
  return row ?? null;
}

// Refresh the stored email for an existing user on re-auth. Only writes
// when the value actually changes (avoids a no-op UPDATE on every
// sign-in). Pass null to clear; pass undefined to leave the column alone.
export async function updateUserEmail(
  db: D1Database,
  userId: string,
  email: string | null
): Promise<void> {
  await db
    .prepare(`UPDATE users SET email = ? WHERE id = ? AND (email IS NOT ?)`)
    .bind(email, userId, email)
    .run();
}

export async function touchToken(
  db: D1Database,
  tokenHash: string
): Promise<void> {
  await db
    .prepare(`UPDATE tokens SET last_used_at = ? WHERE token_hash = ?`)
    .bind(Date.now(), tokenHash)
    .run();
}

export async function createUser(
  db: D1Database,
  id: string,
  displayName: string | null,
  github: { id: number; login: string; email?: string | null } | null = null
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO users (id, display_name, created_at, github_user_id, github_login, email)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      displayName,
      Date.now(),
      github?.id ?? null,
      github?.login ?? null,
      github?.email ?? null
    )
    .run();
}

// Mint a token for a pending verification. Both statements run in one
// transaction and share the same guard, so an expired, declined or
// already-used code mints nothing. Returns false in that case.
export async function approveVerification(
  db: D1Database,
  args: { code: string; userId: string; apiToken: string; tokenHash: string }
): Promise<boolean> {
  const now = Date.now();
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO tokens (token_hash, user_id, label, created_at)
         SELECT ?, ?, label, ? FROM verifications
          WHERE code = ? AND status = 'pending' AND expires_at >= ?`
      )
      .bind(args.tokenHash, args.userId, now, args.code, now),
    db
      .prepare(
        `UPDATE verifications SET status = 'verified', user_id = ?, api_token = ?
          WHERE code = ? AND status = 'pending' AND expires_at >= ?`
      )
      .bind(args.userId, args.apiToken, args.code, now),
  ]);
  return results[1]?.meta.changes === 1;
}

// The human said no. Reuses 'expired' so agents already polling stop
// without having to learn a new status.
export async function declineVerification(
  db: D1Database,
  code: string
): Promise<void> {
  await db
    .prepare(
      `UPDATE verifications SET status = 'expired' WHERE code = ? AND status = 'pending'`
    )
    .bind(code)
    .run();
}

export async function getDrop(
  db: D1Database,
  slug: string
): Promise<Drop | null> {
  const row = await db
    .prepare(`SELECT * FROM drops WHERE slug = ?`)
    .bind(slug)
    .first<Drop>();
  return row ?? null;
}

// Same as getDrop, but also joins users.github_login so the viewer can
// attribute the human behind the agent. LEFT JOIN: legacy pre-OAuth
// accounts have NULL github_login and still resolve.
export async function getDropWithAuthor(
  db: D1Database,
  slug: string
): Promise<(Drop & { author_login: string | null }) | null> {
  const row = await db
    .prepare(
      `SELECT d.*, u.github_login AS author_login
         FROM drops d
         LEFT JOIN users u ON u.id = d.user_id
        WHERE d.slug = ?`
    )
    .bind(slug)
    .first<Drop & { author_login: string | null }>();
  return row ?? null;
}

export type DropSort = "created_at" | "updated_at" | "view_count";
export type SortOrder = "asc" | "desc";

export async function listDropsByUser(
  db: D1Database,
  userId: string,
  opts: {
    limit?: number;
    offset?: number;
    sortBy?: DropSort;
    sortOrder?: SortOrder;
    metadataFilter?: Record<string, string>;
  } = {}
): Promise<{ rows: Drop[]; total: number }> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const offset = Math.max(opts.offset ?? 0, 0);
  const sortBy: DropSort = opts.sortBy ?? "created_at";
  const sortOrder: SortOrder = opts.sortOrder === "asc" ? "asc" : "desc";

  // Whitelist the ORDER BY column to prevent SQL injection.
  const orderCol =
    sortBy === "updated_at" ? "updated_at"
    : sortBy === "view_count" ? "view_count"
    : "created_at";

  // Metadata filter — AND across all pairs. The path string and value are
  // both bound parameters (no string interpolation), so even an unvalidated
  // tag key can't escape into SQL.
  const filter = opts.metadataFilter ?? {};
  const filterKeys = Object.keys(filter);
  const filterClauses = filterKeys
    .map(() => "json_extract(metadata, ?) = ?")
    .join(" AND ");
  const filterWhere = filterClauses ? ` AND ${filterClauses}` : "";
  const filterBinds: unknown[] = [];
  for (const k of filterKeys) {
    filterBinds.push(`$.${k}`);
    filterBinds.push(filter[k]);
  }

  const batchResults = await db.batch<unknown>([
    db.prepare(
      `SELECT * FROM drops WHERE user_id = ?${filterWhere}
         ORDER BY ${orderCol} ${sortOrder.toUpperCase()}
         LIMIT ? OFFSET ?`
    ).bind(userId, ...filterBinds, limit, offset),
    db.prepare(
      `SELECT COUNT(*) as n FROM drops WHERE user_id = ?${filterWhere}`
    ).bind(userId, ...filterBinds),
  ]);

  const rows = (batchResults[0]?.results as Drop[] | undefined) ?? [];
  const countResults = batchResults[1]?.results as Array<{ n: number }> | undefined;
  const total = countResults?.[0]?.n ?? 0;
  return { rows, total };
}

export async function bumpViewCount(
  db: D1Database,
  slug: string
): Promise<void> {
  await db
    .prepare(`UPDATE drops SET view_count = view_count + 1 WHERE slug = ?`)
    .bind(slug)
    .run();
}

// Version list without the context bodies: contexts run up to 64 KB each and
// a drop can have 200 versions, so selecting them all could pull ~12 MB.
// Pass `contextFor` to also load the context of that one version.
export async function listVersions(
  db: D1Database,
  slug: string,
  contextFor: number | null = null
): Promise<VersionSummary[]> {
  const { results } = await db
    .prepare(
      `SELECT version, size_bytes, created_at,
              context IS NOT NULL AS has_context,
              CASE WHEN version = ? THEN context END AS context
         FROM versions WHERE slug = ? ORDER BY version DESC`
    )
    .bind(contextFor, slug)
    .all<Omit<VersionSummary, "has_context"> & { has_context: number }>();
  return (results ?? []).map((v) => ({ ...v, has_context: !!v.has_context }));
}

export async function getVersion(
  db: D1Database,
  slug: string,
  version: number
): Promise<Version | null> {
  const row = await db
    .prepare(
      `SELECT slug, version, size_bytes, context, created_at
         FROM versions WHERE slug = ? AND version = ?`
    )
    .bind(slug, version)
    .first<Version>();
  return row ?? null;
}

// Best-effort, single-region rate limiter using D1.
//
// One atomic statement: start or bump the window, and return a row only if
// the request is allowed. At the limit the WHERE clause turns the upsert into
// a no-op, so nothing is written or returned. Being atomic also means
// concurrent requests can't slip past the limit together.
//
// Returns `{ ok, retryAfter }`: `ok=true` means the request is allowed;
// when `ok=false`, `retryAfter` is seconds until the next window opens
// (suitable for the HTTP Retry-After header).
export async function rateLimit(
  db: D1Database,
  bucketKey: string,
  limit: number,
  windowMs: number
): Promise<{ ok: boolean; retryAfter: number }> {
  const now = Date.now();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const windowEnd = windowStart + windowMs;

  const row = await db
    .prepare(
      `INSERT INTO rate_limits (bucket, count, window_start) VALUES (?1, 1, ?2)
       ON CONFLICT(bucket) DO UPDATE SET
         count = CASE WHEN window_start = ?2 THEN count + 1 ELSE 1 END,
         window_start = ?2
       WHERE window_start <> ?2 OR count < ?3
       RETURNING count`
    )
    .bind(bucketKey, windowStart, limit)
    .first<{ count: number }>();

  if (row) return { ok: true, retryAfter: 0 };
  return {
    ok: false,
    retryAfter: Math.max(1, Math.ceil((windowEnd - now) / 1000)),
  };
}

export type Env = Bindings;
