import { Hono } from "hono";
import type { Bindings, Drop, Variables } from "./types";
import { authMiddleware } from "./auth";
import { generateSlug, isValidSlug } from "./slug";
import { hashPassword } from "./crypto";
import {
  getDrop,
  getVersion,
  listDropsByUser,
  listVersions,
} from "./db";
import {
  STILL_HELD,
  bodiesDeleted,
  deleteDropStatements,
  deleteVersionStatements,
  heldBinds,
  holdNextVersion,
  limitHit,
  releaseVersion,
  secondsToNextWindow,
  slugTaken,
  unfinishedDelete,
} from "./writes";
import { apiError } from "./errors";
import { registerConnectorApi } from "./connectors";
import { registerLiveApi } from "./live";
import { purgeDrop } from "./edge-cache";
import { deleteRepo } from "./git";

const MAX_HTML_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_TITLE = 200;
const MAX_DESCRIPTION = 500;
const MAX_CONTEXT_BYTES = 64 * 1024; // 64 KB
const MAX_DROPS_PER_USER = 500;
const MAX_VERSIONS_PER_DROP = 200;
const MAX_DAILY_WRITES = 500;
const WRITES_PER_MINUTE = { limit: 60, windowMs: 60_000 };
const WRITES_PER_DAY = { limit: MAX_DAILY_WRITES, windowMs: 86_400_000 };
// The runtime lets one request hold 6 storage connections; more just queue.
const KV_DELETE_CONCURRENCY = 6;

// Drop-level tag bag. Same key/value shape we filter on via
// GET /api/drops?metadata.k=v, so the key regex is also the filter-key
// regex. Snake-case-ish, dots and dashes allowed mid-key, no leading or
// trailing punctuation. See the "Drop metadata" section in CLAUDE.md.
const MAX_METADATA_KEYS = 10;
const MAX_METADATA_KEY_LEN = 64;
const MAX_METADATA_VALUE_LEN = 256;
const METADATA_KEY_RE = /^[a-z0-9_]([a-z0-9_.-]{0,62}[a-z0-9_])?$/i;

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

export const apiRoutes = new Hono<{
  Bindings: Bindings;
  Variables: Variables;
}>();

// In Hono "/drops/*" also matches "/drops" itself. Registering both runs the
// auth lookup twice per request.
apiRoutes.use("/drops/*", authMiddleware);
apiRoutes.use("/me", authMiddleware);
apiRoutes.use("/tokens/*", authMiddleware);
apiRoutes.use("/secrets", authMiddleware);
apiRoutes.use("/secrets/*", authMiddleware);
apiRoutes.use("/connect/*", authMiddleware);
apiRoutes.use("/connectors/*", authMiddleware);

registerLiveApi(apiRoutes);
registerConnectorApi(apiRoutes);

// ───────────────────────────────────────────────────────────────────────
// /api/me — caller's identity, with token + drop count
// ───────────────────────────────────────────────────────────────────────
apiRoutes.on(["GET", "HEAD"], "/me", async (c) => {
  const user = c.get("user");

  const [userRow, tokenRow, countRow] = await Promise.all([
    c.env.DB.prepare(`SELECT id, created_at FROM users WHERE id = ?`)
      .bind(user.id)
      .first<{ id: string; created_at: number }>(),
    c.env.DB.prepare(
      `SELECT substr(token_hash,1,12) AS id, label, created_at, last_used_at
         FROM tokens WHERE token_hash = ?`
    )
      .bind(user.tokenHash)
      .first<{
        id: string;
        label: string | null;
        created_at: number;
        last_used_at: number | null;
      }>(),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM drops WHERE user_id = ?`)
      .bind(user.id)
      .first<{ n: number }>(),
  ]);

  return c.json({
    user_id: user.id,
    created_at: userRow?.created_at ?? null,
    drop_count: countRow?.n ?? 0,
    token: tokenRow ?? null,
  });
});

// ───────────────────────────────────────────────────────────────────────
// /api/tokens — list / revoke
// ───────────────────────────────────────────────────────────────────────
apiRoutes.on(["GET", "HEAD"], "/tokens", async (c) => {
  const user = c.get("user");
  const { results } = await c.env.DB.prepare(
    `SELECT substr(token_hash,1,12) AS id, label, created_at, last_used_at, revoked_at
       FROM tokens WHERE user_id = ? ORDER BY created_at DESC`
  )
    .bind(user.id)
    .all<{
      id: string;
      label: string | null;
      created_at: number;
      last_used_at: number | null;
      revoked_at: number | null;
    }>();
  return c.json(results ?? []);
});

apiRoutes.delete("/tokens/:id", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  if (!/^[0-9a-f]{12}$/.test(id))
    return apiError(c, "invalid_token_id", "Token id must be 12 hex chars.", 400);
  const res = await c.env.DB.prepare(
    `UPDATE tokens SET revoked_at = ? WHERE substr(token_hash,1,12) = ? AND user_id = ?`
  )
    .bind(Date.now(), id, user.id)
    .run();
  if ((res.meta?.changes ?? 0) === 0)
    return apiError(c, "not_found", "No token with that id belongs to you.", 404);
  return new Response(null, { status: 204 });
});

// ───────────────────────────────────────────────────────────────────────
// /api/drops — list (paginated)
// ───────────────────────────────────────────────────────────────────────
apiRoutes.on(["GET", "HEAD"], "/drops", async (c) => {
  const user = c.get("user");
  const q = c.req.query();

  const page = Math.max(parseInt(q.page ?? "1", 10) || 1, 1);
  const pageSizeRaw = parseInt(q.pageSize ?? "", 10);
  const pageSize = Math.min(
    Math.max(Number.isFinite(pageSizeRaw) ? pageSizeRaw : DEFAULT_PAGE_SIZE, 1),
    MAX_PAGE_SIZE
  );
  const sortBy = (q.sortBy === "updated_at" || q.sortBy === "view_count")
    ? q.sortBy
    : "created_at";
  const sortOrder = q.sortOrder === "asc" ? "asc" : "desc";

  // metadata.<key>=<value> filters — AND across pairs. Same key regex as
  // body-side validation so the filter API can't accept tags the body API
  // wouldn't have written in the first place.
  const metadataFilter: Record<string, string> = {};
  for (const [key, value] of Object.entries(q)) {
    if (!key.startsWith("metadata.")) continue;
    const tag = key.slice("metadata.".length);
    if (tag.length === 0 || tag.length > MAX_METADATA_KEY_LEN || !METADATA_KEY_RE.test(tag))
      return apiError(
        c,
        "invalid_arg",
        `Invalid metadata filter key: '${tag.slice(0, 32)}'.`,
        400,
        { pattern: METADATA_KEY_RE.source, max_key_len: MAX_METADATA_KEY_LEN }
      );
    if (value.length > MAX_METADATA_VALUE_LEN)
      return apiError(
        c,
        "invalid_arg",
        `metadata.${tag} filter value exceeds ${MAX_METADATA_VALUE_LEN} chars.`,
        400,
        { key: tag, max_value_len: MAX_METADATA_VALUE_LEN }
      );
    metadataFilter[tag] = value;
  }

  const { rows, total } = await listDropsByUser(c.env.DB, user.id, {
    limit: pageSize,
    offset: (page - 1) * pageSize,
    sortBy,
    sortOrder,
    metadataFilter,
  });

  return c.json({
    data: rows.map((d) => serializeDrop(d, c.env.PUBLIC_URL)),
    pagination: {
      page,
      page_size: pageSize,
      total_items: total,
      total_pages: Math.max(1, Math.ceil(total / pageSize)),
      sort_by: sortBy,
      sort_order: sortOrder,
    },
  });
});

// ───────────────────────────────────────────────────────────────────────
// POST /api/drops — create (mints v1). Returns the full Drop, 201.
// ───────────────────────────────────────────────────────────────────────
apiRoutes.post("/drops", async (c) => {
  const user = c.get("user");
  const checked = await readCreateBody(c);

  // Limits, quota and slug check in one round trip. The daily hit runs first
  // and counts only if the per-minute bucket still has room, so a write the
  // minute limit refuses doesn't also use up the day.
  const now = Date.now();
  const minute = { bucket: `write:${user.id}`, ...WRITES_PER_MINUTE };
  const daily = { bucket: `daily:${user.id}`, ...WRITES_PER_DAY };
  let slug = generateSlug();
  const [dailyHit, minuteHit, countRes, slugRes, staleRes] = await c.env.DB.batch<any>([
    limitHit(c.env.DB, now, daily, minute),
    limitHit(c.env.DB, now, minute),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM drops WHERE user_id = ?`).bind(
      user.id
    ),
    slugTaken(c.env.DB, slug),
    unfinishedDelete(c.env.DB, now),
  ]);
  finishOldDelete(c, staleRes);
  if (!minuteHit!.results.length) return writeRateLimited(c, now);
  if (!dailyHit!.results.length) {
    const retryAfter = secondsToNextWindow(now, daily.windowMs);
    c.header("Retry-After", String(retryAfter));
    return apiError(
      c,
      "daily_quota_exceeded",
      `Daily write quota of ${MAX_DAILY_WRITES} exceeded.`,
      429,
      { max: MAX_DAILY_WRITES, retry_after_seconds: retryAfter }
    );
  }
  if (checked instanceof Response) return checked;

  // Per-user drop quota — 429 since it's a "too many" condition.
  if ((countRes!.results[0]?.n ?? 0) >= MAX_DROPS_PER_USER) {
    return apiError(
      c,
      "quota_exceeded",
      `Account drop quota of ${MAX_DROPS_PER_USER} reached.`,
      429,
      { max: MAX_DROPS_PER_USER }
    );
  }

  if (slugRes!.results.length) {
    for (let i = 0; i < 5; i++) {
      slug = generateSlug();
      if (!(await slugTaken(c.env.DB, slug).first())) break;
    }
  }

  // Passcode (stored in the legacy `password_hash` / `password_salt` columns
  // — the columns predate the user-facing rename to "passcode" but the
  // hashing semantics are identical).
  const { title, description, html, passcode, context, metadataRaw, responsesEnabled } = checked;
  const hashed = passcode ? await hashPassword(passcode) : null;

  const created: Drop = {
    slug,
    user_id: user.id,
    title,
    description,
    password_hash: hashed?.hash ?? null,
    password_salt: hashed?.salt ?? null,
    latest_version: 1,
    view_count: 0,
    metadata: metadataRaw,
    responses_enabled: responsesEnabled ? 1 : 0,
    created_at: Date.now(),
    updated_at: 0,
  };
  created.updated_at = created.created_at;

  // Body first, rows second: a drop is never visible before its HTML is. If the
  // commit reports an error it may still have landed, so the body stays.
  await c.env.DROPS_KV.put(`html:${slug}:v1`, html);
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO drops
         (slug, user_id, title, description, password_hash, password_salt,
          latest_version, view_count, metadata, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)`
    ).bind(
      slug, user.id, title, description, created.password_hash,
      created.password_salt, metadataRaw, created.created_at,
      created.updated_at
    ),
    c.env.DB.prepare(
      `INSERT INTO versions (slug, version, size_bytes, context, created_at)
       VALUES (?, 1, ?, ?, ?)`
    ).bind(slug, byteLength(html), context || null, created.created_at),
    // Its own statement, and only when asked for: deployments that haven't
    // applied migrations/0003 yet keep publishing normally.
    ...setResponsesEnabled(c.env.DB, slug, responsesEnabled),
  ]);

  // Answer from the values just written. Re-reading the row could fail after
  // the drop was saved, and the caller's retry would then make a duplicate.
  return c.json(serializeDrop(created, c.env.PUBLIC_URL), 201);
});

// ───────────────────────────────────────────────────────────────────────
// PUT /api/drops/:slug — mint a NEW VERSION. Requires html.
// Title/description may be updated alongside the new version.
// ───────────────────────────────────────────────────────────────────────
apiRoutes.put("/drops/:slug", async (c) => {
  const user = c.get("user");
  const slug = c.req.param("slug");
  if (!isValidSlug(slug))
    return apiError(c, "invalid_slug", "Slug must be 6–12 base62 chars.", 400);
  const checked = await readUpdateBody(c);

  // Ownership, limit and version number in one round trip. The number is taken
  // before the limit hit so it can see whether that hit will be allowed. A body
  // we'll refuse doesn't take one.
  const now = Date.now();
  const minute = { bucket: `write:${user.id}`, ...WRITES_PER_MINUTE };
  const [dropRes, heldRes, minuteHit, staleRes] = await c.env.DB.batch<any>([
    c.env.DB.prepare(`SELECT * FROM drops WHERE slug = ?`).bind(slug),
    checked instanceof Response
      ? c.env.DB.prepare(`SELECT 1 LIMIT 0`)
      : holdNextVersion(c.env.DB, now, slug, user.id, minute),
    limitHit(c.env.DB, now, minute),
    unfinishedDelete(c.env.DB, now),
  ]);
  finishOldDelete(c, staleRes);

  const version = heldRes!.results[0]?.count as number | undefined;
  if (!minuteHit!.results.length) return writeRateLimited(c, now);
  const drop = dropRes!.results[0] as Drop | undefined;
  if (!drop) return apiError(c, "not_found", "No such drop.", 404);
  if (drop.user_id !== user.id)
    return apiError(c, "forbidden", "This drop belongs to another user.", 403);
  if (
    drop.latest_version >= MAX_VERSIONS_PER_DROP ||
    (version && version > MAX_VERSIONS_PER_DROP)
  ) {
    if (version)
      c.executionCtx.waitUntil(releaseVersion(c.env.DB, slug, version).run());
    return apiError(
      c,
      "version_limit_reached",
      `Per-drop version cap of ${MAX_VERSIONS_PER_DROP} reached.`,
      429,
      { max: MAX_VERSIONS_PER_DROP }
    );
  }
  if (checked instanceof Response) return checked;
  if (!version) throw new Error("no version number for an allowed update");

  // Body first, rows second: a version is never visible before its HTML is. If
  // either step reports an error it may still have landed, so nothing is undone
  // here (see holdNextVersion).
  const { title, description, html, context, metadataRaw, responsesEnabled } = checked;
  await c.env.DROPS_KV.put(`html:${slug}:v${version}`, html);
  const savedAt = Date.now();
  const held = heldBinds(slug, version, now);
  const saved = await c.env.DB.batch<any>([
    // Before the UPDATE, so the row it returns has the new setting.
    ...setResponsesEnabled(c.env.DB, slug, responsesEnabled),
    c.env.DB.prepare(
      `INSERT INTO versions (slug, version, size_bytes, context, created_at)
       SELECT slug, ?, ?, ?, ? FROM drops
        WHERE slug = ? AND user_id = ? AND ${STILL_HELD}`
    ).bind(version, byteLength(html), context || null, savedAt, slug, user.id, ...held),
    c.env.DB.prepare(
      `UPDATE drops
          SET title = COALESCE(?, title),
              description = COALESCE(?, description),
              metadata = COALESCE(?, metadata),
              latest_version = MAX(latest_version, ?),
              updated_at = ?
        WHERE slug = ? AND user_id = ? AND ${STILL_HELD}
        RETURNING *`
    ).bind(
      title ?? null, description ?? null, metadataRaw,
      version, savedAt, slug, user.id, ...held
    ),
    releaseVersion(c.env.DB, slug, version),
  ]);
  const updated = saved[saved.length - 2]!.results[0] as Drop | undefined;
  if (!updated) {
    // The drop was deleted while this update was in flight. Its slug is never
    // given to another drop, so the body can go.
    if (await getDrop(c.env.DB, slug)) throw new Error("version number expired");
    c.executionCtx.waitUntil(c.env.DROPS_KV.delete(`html:${slug}:v${version}`));
    return apiError(c, "not_found", "No such drop.", 404);
  }
  await purgeDrop(slug);
  return c.json(serializeDrop(updated, c.env.PUBLIC_URL));
});

// ───────────────────────────────────────────────────────────────────────
// PATCH /api/drops/:slug — metadata-only update. No new version minted.
// ───────────────────────────────────────────────────────────────────────
apiRoutes.patch("/drops/:slug", async (c) => {
  const user = c.get("user");
  const slug = c.req.param("slug");
  if (!isValidSlug(slug))
    return apiError(c, "invalid_slug", "Slug must be 6–12 base62 chars.", 400);

  const drop = await getDrop(c.env.DB, slug);
  if (!drop) return apiError(c, "not_found", "No such drop.", 404);
  if (drop.user_id !== user.id)
    return apiError(c, "forbidden", "This drop belongs to another user.", 403);

  const body = (await c.req.json().catch(() => null)) as
    | {
        title?: string;
        description?: string;
        html?: string;
        metadata?: unknown;
        responses_enabled?: unknown;
      }
    | null;
  if (!body) return apiError(c, "invalid_json", "Request body must be JSON.", 400);

  const badTypes = nonStringFields(body as Record<string, unknown>, [
    "title", "description", "html",
  ]);
  if (badTypes.length > 0)
    return apiError(
      c,
      "invalid_arg",
      `These fields must be strings: ${badTypes.join(", ")}.`,
      400,
      { fields: badTypes }
    );

  if (body.html !== undefined)
    return apiError(
      c,
      "metadata_only_on_patch",
      "PATCH does not accept `html`. To upload new HTML, use PUT.",
      400
    );

  const title = body.title?.trim();
  const description = body.description?.trim();
  if (title !== undefined && title.length === 0)
    return apiError(c, "title_required", "Title cannot be an empty string.", 400);
  if (title && title.length > MAX_TITLE)
    return apiError(c, "title_too_long", `Title exceeds ${MAX_TITLE} chars.`, 400, {
      max: MAX_TITLE,
    });
  if (description && description.length > MAX_DESCRIPTION)
    return apiError(
      c,
      "description_too_long",
      `Description exceeds ${MAX_DESCRIPTION} chars.`,
      400,
      { max: MAX_DESCRIPTION }
    );

  if (body.responses_enabled !== undefined && typeof body.responses_enabled !== "boolean")
    return apiError(c, "invalid_arg", "`responses_enabled` must be true or false.", 400);

  // Replace-whole semantics: absent → untouched, {} → cleared, {k:v} → overwrite.
  let metadataRaw: string | null = null;
  if (body.metadata !== undefined) {
    const m = validateMetadata(body.metadata);
    if (!m.ok) return apiError(c, "invalid_arg", m.message, 400, m.details);
    metadataRaw = m.raw;
  }

  for (const q of setResponsesEnabled(c.env.DB, slug, body.responses_enabled))
    await q.run();
  const updated = await c.env.DB.prepare(
    `UPDATE drops
        SET title = COALESCE(?, title),
            description = COALESCE(?, description),
            metadata = COALESCE(?, metadata),
            updated_at = ?
      WHERE slug = ? AND user_id = ?
      RETURNING *`
  )
    .bind(
      title ?? null, description ?? null, metadataRaw,
      Date.now(), slug, user.id
    )
    .first<Drop>();
  // Deleted since the check above.
  if (!updated) return apiError(c, "not_found", "No such drop.", 404);
  await purgeDrop(slug);
  return c.json(serializeDrop(updated, c.env.PUBLIC_URL));
});

// ───────────────────────────────────────────────────────────────────────
// GET /api/drops/:slug — metadata for one of mine
// ───────────────────────────────────────────────────────────────────────
apiRoutes.on(["GET", "HEAD"], "/drops/:slug", async (c) => {
  const user = c.get("user");
  const slug = c.req.param("slug");
  if (!isValidSlug(slug))
    return apiError(c, "invalid_slug", "Slug must be 6–12 base62 chars.", 400);

  const drop = await getDrop(c.env.DB, slug);
  if (!drop) return apiError(c, "not_found", "No such drop.", 404);
  if (drop.user_id !== user.id)
    return apiError(c, "forbidden", "This drop belongs to another user.", 403);

  return c.json(serializeDrop(drop, c.env.PUBLIC_URL));
});

// ───────────────────────────────────────────────────────────────────────
// GET /api/drops/:slug/versions — list versions of a drop
// ───────────────────────────────────────────────────────────────────────
apiRoutes.on(["GET", "HEAD"], "/drops/:slug/versions", async (c) => {
  const user = c.get("user");
  const slug = c.req.param("slug");
  if (!isValidSlug(slug))
    return apiError(c, "invalid_slug", "Slug must be 6–12 base62 chars.", 400);
  const drop = await getDrop(c.env.DB, slug);
  if (!drop) return apiError(c, "not_found", "No such drop.", 404);
  if (drop.user_id !== user.id)
    return apiError(c, "forbidden", "This drop belongs to another user.", 403);

  const versions = await listVersions(c.env.DB, slug);
  return c.json(
    versions.map((v) => ({
      version: v.version,
      size_bytes: v.size_bytes,
      has_context: v.has_context,
      created_at: v.created_at,
      is_latest: v.version === drop.latest_version,
    }))
  );
});

// ───────────────────────────────────────────────────────────────────────
// GET /api/drops/:slug/v/:n — specific version metadata + context
// ───────────────────────────────────────────────────────────────────────
apiRoutes.on(["GET", "HEAD"], "/drops/:slug/v/:n", async (c) => {
  const user = c.get("user");
  const slug = c.req.param("slug");
  const n = parseInt(c.req.param("n"), 10);
  if (!isValidSlug(slug) || !Number.isFinite(n) || n < 1)
    return apiError(c, "invalid_arg", "Slug or version is malformed.", 400);
  const drop = await getDrop(c.env.DB, slug);
  if (!drop) return apiError(c, "not_found", "No such drop.", 404);
  if (drop.user_id !== user.id)
    return apiError(c, "forbidden", "This drop belongs to another user.", 403);

  const v = await getVersion(c.env.DB, slug, n);
  if (!v) return apiError(c, "version_not_found", "No such version on this drop.", 404);
  return c.json({
    slug,
    version: v.version,
    size_bytes: v.size_bytes,
    context: v.context,
    created_at: v.created_at,
    is_latest: v.version === drop.latest_version,
  });
});

// ───────────────────────────────────────────────────────────────────────
// DELETE /api/drops/:slug/v/:n — delete a single version.
// Refuses to delete the last remaining version. Returns the full Drop.
// ───────────────────────────────────────────────────────────────────────
apiRoutes.delete("/drops/:slug/v/:n", async (c) => {
  const user = c.get("user");
  const slug = c.req.param("slug");
  const n = parseInt(c.req.param("n"), 10);
  if (!isValidSlug(slug) || !Number.isFinite(n) || n < 1)
    return apiError(c, "invalid_arg", "Slug or version is malformed.", 400);

  // The git copy first: its history would still hold the deleted page. If the
  // delete is refused below, the next clone just builds it again.
  await deleteRepo(c.env, slug, user.id);
  const now = Date.now();
  const dropRow = c.env.DB.prepare(`SELECT * FROM drops WHERE slug = ?`).bind(slug);
  const results = await c.env.DB.batch<any>([
    dropRow,
    c.env.DB.prepare(`SELECT version FROM versions WHERE slug = ?`).bind(slug),
    ...deleteVersionStatements(c.env.DB, now, slug, user.id, n),
    dropRow,
  ]);
  const drop = results[0]!.results[0] as Drop | undefined;
  if (!drop) return apiError(c, "not_found", "No such drop.", 404);
  if (drop.user_id !== user.id)
    return apiError(c, "forbidden", "This drop belongs to another user.", 403);
  const versions = results[1]!.results as { version: number }[];
  if (!versions.some((v) => v.version === n))
    return apiError(c, "version_not_found", "No such version on this drop.", 404);
  if (versions.length <= 1)
    return apiError(
      c,
      "last_version_cannot_be_deleted",
      "A drop must keep at least one version.",
      409
    );

  // Again, in case someone cloned while the version was being removed.
  await deleteRepo(c.env, slug, user.id);
  await purgeDrop(slug);
  // The version is already gone for every reader. Its number is free again only
  // once its body is surely gone; if this fails, deleting the drop removes it.
  try {
    if (await deleteKey(c.env.DROPS_KV, `html:${slug}:v${n}`))
      await releaseVersion(c.env.DB, slug, n).run();
  } catch (e) {
    console.error("version body left to delete", slug, n, e);
  }
  const updated = results[results.length - 1]!.results[0] as Drop;
  return c.json(serializeDrop(updated, c.env.PUBLIC_URL));
});

// ───────────────────────────────────────────────────────────────────────
// DELETE /api/drops/:slug — delete drop (all versions). 204 No Content.
// ───────────────────────────────────────────────────────────────────────
apiRoutes.delete("/drops/:slug", async (c) => {
  const user = c.get("user");
  const slug = c.req.param("slug");
  if (!isValidSlug(slug))
    return apiError(c, "invalid_slug", "Slug must be 6–12 base62 chars.", 400);

  // Rows first, in one transaction: from here on no route can serve the drop.
  // The same transaction notes which bodies are left to remove, so a failed or
  // interrupted cleanup is finished by the next write instead of forgotten.
  const now = Date.now();
  const [dropRes, ...rest] = await c.env.DB.batch<any>([
    c.env.DB.prepare(`SELECT * FROM drops WHERE slug = ?`).bind(slug),
    ...deleteDropStatements(c.env.DB, now, slug, user.id),
    c.env.DB.prepare(`SELECT count FROM rate_limits WHERE bucket = ?`).bind(
      `delete:${slug}`
    ),
    unfinishedDelete(c.env.DB, now),
  ]);
  finishOldDelete(c, rest[rest.length - 1]);

  const drop = dropRes!.results[0] as Drop | undefined;
  if (!drop) return apiError(c, "not_found", "No such drop.", 404);
  if (drop.user_id !== user.id)
    return apiError(c, "forbidden", "This drop belongs to another user.", 403);

  const highest = rest[rest.length - 2]!.results[0].count as number;
  // waitUntil as well, so the purge still happens if the client disconnects.
  const purged = purgeDrop(slug);
  c.executionCtx.waitUntil(purged);
  c.executionCtx.waitUntil(deleteBodies(c.env, slug, highest));
  await purged;
  return new Response(null, { status: 204 });
});

// ───────────────────────────────────────────────────────────────────────
// POST /api/drops/:slug/passcode — set / change / remove passcode.
// Pass `passcode: ""` to remove. Returns the full Drop.
// ───────────────────────────────────────────────────────────────────────
apiRoutes.post("/drops/:slug/passcode", async (c) => {
  const user = c.get("user");
  const slug = c.req.param("slug");
  if (!isValidSlug(slug))
    return apiError(c, "invalid_slug", "Slug must be 6–12 base62 chars.", 400);
  const drop = await getDrop(c.env.DB, slug);
  if (!drop) return apiError(c, "not_found", "No such drop.", 404);
  if (drop.user_id !== user.id)
    return apiError(c, "forbidden", "This drop belongs to another user.", 403);

  const body = (await c.req.json().catch(() => null)) as
    | { passcode?: string }
    | null;
  if (!body || typeof body.passcode !== "string")
    return apiError(c, "passcode_required", "Body must include `passcode`.", 400);

  let updated: Drop | null;
  if (body.passcode === "") {
    updated = await c.env.DB.prepare(
      `UPDATE drops SET password_hash = NULL, password_salt = NULL,
              updated_at = ? WHERE slug = ? RETURNING *`
    )
      .bind(Date.now(), slug)
      .first<Drop>();
  } else {
    if (body.passcode.length < 4)
      return apiError(
        c,
        "passcode_too_short",
        "Passcode must be at least 4 characters.",
        400,
        { min: 4 }
      );
    const { hash, salt } = await hashPassword(body.passcode);
    updated = await c.env.DB.prepare(
      `UPDATE drops SET password_hash = ?, password_salt = ?, updated_at = ?
         WHERE slug = ? RETURNING *`
    )
      .bind(hash, salt, Date.now(), slug)
      .first<Drop>();
  }

  // Deleted since the check above.
  if (!updated) return apiError(c, "not_found", "No such drop.", 404);
  await purgeDrop(slug);
  return c.json(serializeDrop(updated, c.env.PUBLIC_URL));
});

// ───────────────────────────────────────────────────────────────────────
// Helpers
// ───────────────────────────────────────────────────────────────────────

// Finish one interrupted delete that a write's batch turned up.
function finishOldDelete(c: any, found: D1Result<any> | undefined): void {
  const old = found?.results[0] as { slug: string; latest: number } | undefined;
  if (old) c.executionCtx.waitUntil(deleteBodies(c.env, old.slug, old.latest));
}

// Deletes are repeatable, so ride out a brief storage error. Returns whether
// the first try worked: after an error, that try may still land later.
async function deleteKey(kv: KVNamespace, key: string): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      await kv.delete(key);
      return attempt === 1;
    } catch (e) {
      if (attempt === 3) throw e;
      await new Promise((r) => setTimeout(r, 200 * attempt));
    }
  }
}

// Delete the KV bodies for v1..latest, a few at a time, then the note that
// they were left to delete. If anything fails the note stays.
async function deleteBodies(
  env: Bindings,
  slug: string,
  latest: number
): Promise<void> {
  let next = 1;
  const lane = async () => {
    while (next <= latest) await deleteKey(env.DROPS_KV, `html:${slug}:v${next++}`);
  };
  const lanes = await Promise.allSettled(
    Array.from({ length: KV_DELETE_CONCURRENCY }, lane)
  );
  const failed = lanes.find((l) => l.status === "rejected");
  if (failed) {
    console.error("drop bodies left to delete", slug, failed.reason);
    return;
  }
  await deleteRepo(env, slug); // keeps the note if it fails
  await bodiesDeleted(env.DB, slug).run();
}

// Parse and validate a create body. Returns the error response to send, or the
// clean values. Pure: the caller decides when a problem is reported, because
// rate limits take precedence over a bad body.
async function readCreateBody(
  c: any
): Promise<
  | Response
  | (CreateBody & { metadataRaw: string; responsesEnabled?: boolean })
> {
  const body = (await c.req.json().catch(() => null)) as
    | {
        title?: string;
        description?: string;
        html?: string;
        passcode?: string;
        context?: string;
        metadata?: unknown;
        responses_enabled?: unknown;
      }
    | null;
  if (!body) return apiError(c, "invalid_json", "Request body must be JSON.", 400);

  const badTypes = nonStringFields(body as Record<string, unknown>, [
    "title", "description", "html", "passcode", "context",
  ]);
  if (badTypes.length > 0)
    return apiError(
      c,
      "invalid_arg",
      `These fields must be strings: ${badTypes.join(", ")}.`,
      400,
      { fields: badTypes }
    );

  const valid = validateCreateBody(body);
  if (valid.error)
    return apiError(c, valid.error.code, valid.error.message, 400, valid.error.details);

  if (body.responses_enabled !== undefined && typeof body.responses_enabled !== "boolean")
    return apiError(c, "invalid_arg", "`responses_enabled` must be true or false.", 400);

  // Optional metadata bag — store {} if omitted, validated JSON otherwise.
  let metadataRaw = "{}";
  if (body.metadata !== undefined) {
    const m = validateMetadata(body.metadata);
    if (!m.ok) return apiError(c, "invalid_arg", m.message, 400, m.details);
    metadataRaw = m.raw;
  }

  return { ...valid.value, metadataRaw, responsesEnabled: body.responses_enabled };
}

// Same for an update. `metadataRaw` is null when the caller left it out.
async function readUpdateBody(c: any): Promise<
  | Response
  | {
      title?: string;
      description?: string;
      html: string;
      context?: string;
      metadataRaw: string | null;
      responsesEnabled?: boolean;
    }
> {
  const body = (await c.req.json().catch(() => null)) as
    | {
        title?: string;
        description?: string;
        html?: string;
        context?: string;
        metadata?: unknown;
        responses_enabled?: unknown;
      }
    | null;
  if (!body) return apiError(c, "invalid_json", "Request body must be JSON.", 400);

  const badTypes = nonStringFields(body as Record<string, unknown>, [
    "title", "description", "html", "context",
  ]);
  if (badTypes.length > 0)
    return apiError(
      c,
      "invalid_arg",
      `These fields must be strings: ${badTypes.join(", ")}.`,
      400,
      { fields: badTypes }
    );

  // PUT minted a new version; html is required. Metadata-only updates use PATCH.
  if (body.html === undefined || body.html === "")
    return apiError(
      c,
      "html_required",
      "PUT mints a new version and requires `html`. For metadata-only edits, use PATCH.",
      400
    );

  if (body.responses_enabled !== undefined && typeof body.responses_enabled !== "boolean")
    return apiError(c, "invalid_arg", "`responses_enabled` must be true or false.", 400);

  // Optional metadata replace alongside the new version. null when absent,
  // JSON string when caller is updating (including {} to clear).
  let metadataRaw: string | null = null;
  if (body.metadata !== undefined) {
    const m = validateMetadata(body.metadata);
    if (!m.ok) return apiError(c, "invalid_arg", m.message, 400, m.details);
    metadataRaw = m.raw;
  }

  const sizeBytes = byteLength(body.html);
  if (sizeBytes > MAX_HTML_BYTES)
    return apiError(c, "html_too_large", `HTML exceeds ${MAX_HTML_BYTES} bytes.`, 400, {
      max_bytes: MAX_HTML_BYTES,
    });

  const title = body.title?.trim();
  const description = body.description?.trim();
  if (title !== undefined && title.length === 0)
    return apiError(c, "title_required", "Title cannot be an empty string.", 400);
  if (title && title.length > MAX_TITLE)
    return apiError(c, "title_too_long", `Title exceeds ${MAX_TITLE} chars.`, 400, {
      max: MAX_TITLE,
    });
  if (description && description.length > MAX_DESCRIPTION)
    return apiError(
      c,
      "description_too_long",
      `Description exceeds ${MAX_DESCRIPTION} chars.`,
      400,
      { max: MAX_DESCRIPTION }
    );
  if (body.context && byteLength(body.context) > MAX_CONTEXT_BYTES)
    return apiError(
      c,
      "context_too_large",
      `Context exceeds ${MAX_CONTEXT_BYTES} bytes.`,
      400,
      { max_bytes: MAX_CONTEXT_BYTES }
    );

  return {
    title, description, html: body.html, context: body.context, metadataRaw,
    responsesEnabled: body.responses_enabled,
  };
}

function writeRateLimited(c: any, now: number): Response {
  const retryAfter = secondsToNextWindow(now, WRITES_PER_MINUTE.windowMs);
  c.header("Retry-After", String(retryAfter));
  return apiError(
    c,
    "rate_limited",
    "Write rate limit exceeded (60/min).",
    429,
    { retry_after_seconds: retryAfter }
  );
}

// Defensive runtime check at JSON-body boundaries: JSON.parse will happily
// produce arrays / objects / numbers where the TS annotation says
// `string?`, so we must check before calling .trim() or .length on what
// arrives. Returns the field names that are present but non-string.
function nonStringFields(
  body: Record<string, unknown>,
  fields: readonly string[]
): string[] {
  return fields.filter(
    (f) =>
      body[f] !== undefined && body[f] !== null && typeof body[f] !== "string"
  );
}

function setResponsesEnabled(db: D1Database, slug: string, value: unknown) {
  return typeof value === "boolean"
    ? [db.prepare(`UPDATE drops SET responses_enabled = ? WHERE slug = ?`).bind(value ? 1 : 0, slug)]
    : [];
}

// Canonical Drop JSON shape — every mutating + read endpoint returns this.
function serializeDrop(d: Drop, publicUrl: string) {
  return {
    slug: d.slug,
    title: d.title,
    description: d.description,
    url: `${publicUrl}/p/${d.slug}`,
    raw_url: `${publicUrl}/p/${d.slug}/raw`,
    locked: !!d.password_hash,
    latest_version: d.latest_version,
    view_count: d.view_count,
    // Always present, default {}. Stripe-style: never omit, never undefined.
    metadata: parseMetadata(d.metadata),
    responses_enabled: !!d.responses_enabled,
    created_at: d.created_at,
    updated_at: d.updated_at,
  };
}

// Parse the JSON TEXT column into the public Record<string,string> shape.
// Defensive: malformed rows (corruption, manual edit, schema-pre-default)
// degrade to {} rather than 500ing the response.
export function parseMetadata(
  raw: string | null | undefined
): Record<string, string> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (typeof val === "string") out[k] = val;
    }
    return out;
  } catch {
    return {};
  }
}

// Body-side validator. Returns either a clean object + DB-ready JSON, or
// a structured error suitable for apiError(..., "invalid_arg", ...).
//
// Semantics:
//   value === undefined → caller decides (POST: empty default; PUT/PATCH: leave untouched)
//   value === null      → rejected (callers should omit to leave untouched)
//   value === {}        → cleared
//   value === { k: v }  → replace whole map
type MetadataResult =
  | { ok: true; clean: Record<string, string>; raw: string }
  | { ok: false; message: string; details?: Record<string, unknown> };

function validateMetadata(value: unknown): MetadataResult {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, message: "`metadata` must be a plain object." };
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length > MAX_METADATA_KEYS) {
    return {
      ok: false,
      message: `metadata has too many keys (max ${MAX_METADATA_KEYS}).`,
      details: { max_keys: MAX_METADATA_KEYS, given: keys.length },
    };
  }
  const clean: Record<string, string> = {};
  for (const k of keys) {
    if (k.length > MAX_METADATA_KEY_LEN) {
      return {
        ok: false,
        message: `metadata key '${k.slice(0, 32)}…' exceeds ${MAX_METADATA_KEY_LEN} chars.`,
        details: { max_key_len: MAX_METADATA_KEY_LEN, key: k.slice(0, 32) },
      };
    }
    if (!METADATA_KEY_RE.test(k)) {
      return {
        ok: false,
        message: `metadata key '${k}' is not a valid identifier (alphanumerics, _, ., -; no leading or trailing punctuation).`,
        details: { key: k, pattern: METADATA_KEY_RE.source },
      };
    }
    const v = obj[k];
    if (typeof v !== "string") {
      return {
        ok: false,
        message: `metadata.${k} must be a string (got ${typeof v}).`,
        details: { key: k, got: typeof v },
      };
    }
    if (v.length > MAX_METADATA_VALUE_LEN) {
      return {
        ok: false,
        message: `metadata.${k} exceeds ${MAX_METADATA_VALUE_LEN} chars.`,
        details: { key: k, max_value_len: MAX_METADATA_VALUE_LEN },
      };
    }
    clean[k] = v;
  }
  return { ok: true, clean, raw: JSON.stringify(clean) };
}

function byteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

type CreateBody = {
  title: string;
  description: string;
  html: string;
  passcode: string;
  context: string;
};

type ValidationError = {
  code: "title_required" | "title_too_long" | "description_too_long"
       | "html_required" | "html_too_large" | "context_too_large";
  message: string;
  details?: Record<string, unknown>;
};

function validateCreateBody(body: {
  title?: string;
  description?: string;
  html?: string;
  passcode?: string;
  context?: string;
}): { error?: ValidationError; value: CreateBody } {
  const title = (body.title ?? "").trim();
  const description = (body.description ?? "").trim();
  const html = body.html ?? "";
  const passcode = body.passcode ?? "";
  const context = body.context ?? "";
  const value = { title, description, html, passcode, context };

  if (!title)
    return { error: { code: "title_required", message: "Title is required." }, value };
  if (title.length > MAX_TITLE)
    return {
      error: {
        code: "title_too_long",
        message: `Title exceeds ${MAX_TITLE} chars.`,
        details: { max: MAX_TITLE },
      },
      value,
    };
  if (description.length > MAX_DESCRIPTION)
    return {
      error: {
        code: "description_too_long",
        message: `Description exceeds ${MAX_DESCRIPTION} chars.`,
        details: { max: MAX_DESCRIPTION },
      },
      value,
    };
  if (!html)
    return { error: { code: "html_required", message: "HTML body is required." }, value };
  if (byteLength(html) > MAX_HTML_BYTES)
    return {
      error: {
        code: "html_too_large",
        message: `HTML exceeds ${MAX_HTML_BYTES} bytes.`,
        details: { max_bytes: MAX_HTML_BYTES },
      },
      value,
    };
  if (context && byteLength(context) > MAX_CONTEXT_BYTES)
    return {
      error: {
        code: "context_too_large",
        message: `Context exceeds ${MAX_CONTEXT_BYTES} bytes.`,
        details: { max_bytes: MAX_CONTEXT_BYTES },
      },
      value,
    };
  return { value };
}
