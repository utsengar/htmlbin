// Shared by live.ts and connectors.ts: request checks, stored keys and caps.

import type { Context, Hono } from "hono";
import type { Bindings, Variables } from "./types";
import { decryptSecret, encryptSecret } from "./crypto";
import { rateLimit } from "./db";
import { apiError } from "./errors";
import { checkUpstreamUrl, UpstreamError, type SourceAuth } from "./upstream";

export const SECRET_LIMITS = {
  secrets_per_account: 20,
  secret_daily_limit_default: 500,
  secret_daily_limit_max: 5000,
} as const;

export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const HEADER_RE = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
// Headers that change routing or framing rather than carry a key.
export const BLOCKED_HEADER_RE =
  /^(host|cookie|connection|upgrade|expect|te|trailer|transfer-encoding|content-.*|cf-.*|x-forwarded-.*|proxy-.*)$/i;

export type Ctx = Context<{ Bindings: Bindings; Variables: Variables }>;
export type App = Hono<{ Bindings: Bindings; Variables: Variables }>;
export type SecretRow = {
  user_id: string;
  name: string;
  host: string;
  iv: string;
  ciphertext: string;
  daily_limit: number;
  created_at: number;
  updated_at: number;
};

export const today = () => new Date().toISOString().slice(0, 10);
export const bad = (c: Ctx, message: string, details?: Record<string, unknown>) =>
  apiError(c, "invalid_arg", message, 400, details);

export async function writeLimited(c: Ctx): Promise<Response | null> {
  const rl = await rateLimit(c.env.DB, `write:${c.get("user").id}`, 60, 60_000);
  return rl.ok ? null : limited(c, "Write rate limit exceeded (60/min).", rl.retryAfter);
}

export function limited(c: Ctx, message: string, retryAfter: number) {
  c.header("Retry-After", String(retryAfter));
  return apiError(c, "rate_limited", message, 429, { retry_after_seconds: retryAfter });
}

export function intIn(v: unknown, min: number, max: number, fallback: number): number | null {
  if (v === undefined) return fallback;
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : null;
}

export const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

// Returns a problem string on bad input.
export function parseAuth(v: unknown): SourceAuth | string {
  if (!isObject(v)) return "`auth` must be an object.";
  const { secret, header, prefix } = v;
  if (typeof secret !== "string" || !SECRET_NAME_RE.test(secret))
    return "`auth.secret` must name a stored key.";
  const h = header ?? "Authorization";
  if (typeof h !== "string" || !HEADER_RE.test(h) || BLOCKED_HEADER_RE.test(h))
    return "`auth.header` is not allowed.";
  const p = prefix ?? (header === undefined ? "Bearer " : "");
  if (typeof p !== "string" || !/^[\x20-\x7e]{0,32}$/.test(p)) return "`auth.prefix` is not valid.";
  return { secret, header: h, prefix: p };
}

// ───────────────────────────────────────────────────────────────────────
// Stored keys and caps
// ───────────────────────────────────────────────────────────────────────

export class KeyLimitError extends UpstreamError {}

export const secretContext = (userId: string, name: string, host: string) => `${userId}|${name}|${host}`;

export const getSecret = (db: D1Database, userId: string, name: string) =>
  db.prepare(`SELECT * FROM secrets WHERE user_id = ? AND name = ?`).bind(userId, name).first<SecretRow>();

// Validate and store a key. Returns what was wrong, or null once saved.
export async function saveSecret(
  env: Bindings, userId: string, name: string, body: Record<string, unknown>
): Promise<{ code: "invalid_arg" | "quota_exceeded"; message: string } | null> {
  const invalid = (message: string) => ({ code: "invalid_arg" as const, message });
  const { value, host } = body;
  if (typeof value !== "string" || !/^[\x21-\x7e]{8,4096}$/.test(value))
    return invalid("The key must be 8-4096 printable characters with no spaces.");
  if (typeof host !== "string") return invalid("`host` is required, e.g. api.example.com.");
  if (checkUpstreamUrl(`https://${host}/`, env) || new URL(`https://${host}/`).hostname !== host)
    return invalid("`host` must be a lowercase public host name with no path.");
  const { secrets_per_account: max, secret_daily_limit_max: dailyMax } = SECRET_LIMITS;
  const dailyLimit = intIn(body.daily_limit, 1, dailyMax, SECRET_LIMITS.secret_daily_limit_default);
  if (dailyLimit === null) return invalid(`\`daily_limit\` must be 1-${dailyMax}.`);
  if (!(await getSecret(env.DB, userId, name))) {
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM secrets WHERE user_id = ?`)
      .bind(userId)
      .first<{ n: number }>();
    if ((n?.n ?? 0) >= max) return { code: "quota_exceeded", message: `An account can store ${max} keys.` };
  }
  const enc = await encryptSecret(value, secretContext(userId, name, host), env.TOKEN_PEPPER);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO secrets (user_id, name, host, iv, ciphertext, daily_limit, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, name) DO UPDATE SET host = excluded.host, iv = excluded.iv,
       ciphertext = excluded.ciphertext, daily_limit = excluded.daily_limit,
       updated_at = excluded.updated_at`
  )
    .bind(userId, name, host, enc.iv, enc.ciphertext, dailyLimit, now, now)
    .run();
  return null;
}

// Decrypt a key for one call to `host`, counting it against the key's cap.
export async function readSecret(
  env: Bindings, userId: string, name: string, host: string
): Promise<string> {
  const row = await getSecret(env.DB, userId, name);
  if (!row) throw new UpstreamError("This source's key is missing.");
  // The key may have been re-saved for another host since.
  if (row.host !== host) throw new UpstreamError("This source's key belongs to another host.");
  if (!(await spend(env.DB, `secret:${userId}:${row.name}`, row.daily_limit)))
    throw new KeyLimitError("This page's key has reached its daily limit.");
  try {
    return await decryptSecret(row, secretContext(userId, row.name, row.host), env.TOKEN_PEPPER);
  } catch {
    throw new UpstreamError("This source's key could not be read. Save it again.");
  }
}

// Take one unit from today's allowance. A single statement, so concurrent
// calls can't pass the limit. False means the cap is reached.
export async function spend(db: D1Database, bucket: string, limit: number): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO usage_counts (bucket, day, count) VALUES (?, ?, 1)
       ON CONFLICT(bucket, day) DO UPDATE SET count = count + 1 WHERE count < ?
       RETURNING count`
    )
    .bind(bucket, today(), limit)
    .first<{ count: number }>();
  return row !== null;
}
