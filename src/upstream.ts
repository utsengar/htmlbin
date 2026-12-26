// The only place htmlbin calls a third-party API for a page.
//
// A page never supplies a URL. The owner fixes host, path and method up front;
// a visitor can only fill declared query parameters. Everything here assumes
// the owner's config, the visitor's input and the upstream's reply are all
// hostile.

import type { Bindings } from "./types";
import { mockUpstream, MOCK_SUFFIX } from "./mock-upstream";

const TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
export const MAX_RESULT_BYTES = 64 * 1024;

export type SourceAuth = {
  secret: string;
  header?: string;
  prefix?: string;
};
export type ParamRule = { max_length: number };
export type SourceConfig = {
  auth?: SourceAuth;
  fields?: string[];
  params?: Record<string, ParamRule>;
  // Set when the source is a connector's tool instead of a plain URL.
  mcp?: { connector: string; tool: string; arguments: Record<string, unknown> };
  public?: boolean;
};

// Messages are shown to visitors and stored as `last_error`, so they must
// never contain a URL, a header or a response body.
export class UpstreamError extends Error {}

// Returns a problem string, or null when the URL is safe to call.
export function checkUpstreamUrl(raw: string, env: Bindings): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "`url` is not a valid URL.";
  }
  if (u.protocol !== "https:") return "`url` must use https.";
  if (u.username || u.password) return "`url` must not contain credentials.";
  if (u.port) return "`url` must use the default https port.";
  if (u.hash) return "`url` must not contain a fragment.";
  // The URL parser normalises every IPv4 spelling to dotted form.
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") || /^[\d.]+$/.test(host))
    return "`url` must use a public host name, not an IP address.";
  if (
    !host.includes(".") ||
    /\.(local|localhost|internal|intranet|lan|home|corp|arpa|onion)$/.test(host)
  )
    return "`url` must use a public host name.";
  // Calling ourselves could loop, and preview hosts share production data.
  const self = new URL(env.PUBLIC_URL).hostname.replace(/^www\./, "");
  if (host === self || host.endsWith(`.${self}`) || host.endsWith(".workers.dev"))
    return "`url` cannot point at this host.";
  return null;
}

export type SafeResponse = { ok: boolean; status: number; headers: Headers; text: string };

// Every outside request goes through here: the address is re-checked each
// time, redirects are refused, and time and size are capped. `untilEvent` stops
// reading a server-sent event stream as soon as it returns true.
export async function safeFetch(
  env: Bindings,
  url: string,
  init: { method?: string; headers?: HeadersInit; body?: string } = {},
  opts: { timeoutMs?: number; untilEvent?: (textSoFar: string) => boolean } = {}
): Promise<SafeResponse> {
  if (checkUpstreamUrl(url, env)) throw new UpstreamError("This source's address is not allowed.");
  const request = new Request(url, {
    ...init,
    // A redirect could carry the key to another host, so it is an error.
    redirect: "manual",
    signal: AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS),
  });
  try {
    const res =
      env.GITHUB_CLIENT_ID === "dev-mock" && new URL(url).hostname.endsWith(MOCK_SUFFIX)
        ? await mockUpstream(request)
        : await fetch(request);
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      throw new UpstreamError("The source tried to redirect.");
    }
    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers,
      text: await readCapped(res, opts.untilEvent),
    };
  } catch (e) {
    if (e instanceof UpstreamError) throw e;
    throw new UpstreamError("The source could not be reached in time.");
  }
}

export async function callUpstream(
  env: Bindings,
  source: { url: string; config: SourceConfig },
  params: Record<string, string>,
  secret: string | null
): Promise<unknown> {
  const url = new URL(source.url);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

  const headers = new Headers({
    Accept: "application/json",
    "User-Agent": "htmlbin/1.0",
  });
  const { auth, fields } = source.config;
  if (auth) {
    if (!secret) throw new UpstreamError("This source's key is missing.");
    headers.set(auth.header ?? "Authorization", (auth.prefix ?? "") + secret);
  }

  const res = await safeFetch(env, url.href, { headers });
  if (!res.ok) throw new UpstreamError(`The source returned status ${res.status}.`);
  const text = res.text;

  // Some APIs echo the request back. Refuse rather than publish the key.
  if (secret && text.includes(secret))
    throw new UpstreamError("The source's reply contained the key.");

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new UpstreamError("The source did not return JSON.");
  }
  return publicResult(data, fields);
}

// What visitors get: only the listed fields, and never too much of them.
export function publicResult(data: unknown, fields: string[] | undefined): unknown {
  const result = fields ? pickFields(data, fields) : data;
  if (new TextEncoder().encode(JSON.stringify(result ?? null)).length > MAX_RESULT_BYTES)
    throw new UpstreamError("The source returned too much data. List fewer `fields`.");
  return result ?? null;
}

async function readCapped(
  res: Response,
  untilEvent?: (textSoFar: string) => boolean
): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out + decoder.decode();
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new UpstreamError("The source returned too much data.");
    }
    out += decoder.decode(value, { stream: true });
    if (untilEvent?.(out)) {
      await reader.cancel();
      return out;
    }
  }
}

// Keep only the listed fields. `a.b` walks objects, `items[].title` walks
// every element of an array, and a bare `[]` starts at a top-level array.
export function pickFields(data: unknown, fields: string[]): unknown {
  return project(
    data,
    fields.map((f) =>
      f
        .split(".")
        .flatMap((s) => (s.endsWith("[]") ? [s.slice(0, -2), "[]"] : [s]))
        .filter((s) => s !== "")
    )
  );
}

function project(value: unknown, paths: string[][]): unknown {
  if (paths.some((p) => p.length === 0)) return value;
  if (Array.isArray(value)) {
    const rest = paths.filter((p) => p[0] === "[]").map((p) => p.slice(1));
    return rest.length ? value.map((v) => project(v, rest)) : undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const out: Record<string, unknown> = {};
  for (const key of new Set(paths.map((p) => p[0]!))) {
    if (!Object.hasOwn(value, key)) continue;
    const sub = project(
      (value as Record<string, unknown>)[key],
      paths.filter((p) => p[0] === key).map((p) => p.slice(1))
    );
    if (sub !== undefined) out[key] = sub;
  }
  return out;
}
