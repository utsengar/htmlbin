// A small MCP client: list a remote server's tools, call one, and sign in to
// the server with OAuth. Everything the server sends is untrusted, and every
// request goes through safeFetch().
//
// Speaks the stateless 2026-07-28 revision first and falls back to the older
// initialize handshake. Sessions, prompts, resources and server-to-client
// requests are left out: a page only ever needs one tool's answer.
// Spec: https://modelcontextprotocol.io/specification/2026-07-28

import type { Bindings } from "./types";
import { checkUpstreamUrl, safeFetch, UpstreamError, type SafeResponse } from "./upstream";

const MODERN = "2026-07-28";
const LEGACY = "2025-11-25";
// Header mismatch, missing capability, unsupported version. Any other 4xx
// means the server predates MODERN.
const MODERN_ERRORS = [-32020, -32021, -32022];
const CALL_TIMEOUT_MS = 15_000;
const MAX_TOOL_PAGES = 5;
const MAX_TOOLS = 100;
const CLIENT_INFO = { name: "htmlbin", version: "1.0.0" };

export type McpServer = { url: string; headers: Record<string, string> };
export type McpTool = {
  name: string;
  description: string;
  // What the server claims. Used to pick safe defaults, never as proof.
  read_only: boolean;
  // Arguments the server wants repeated as Mcp-Param-* headers.
  param_headers: Record<string, string>;
};

// The server wants a sign-in, or no longer accepts the one we have.
export class McpAuthError extends UpstreamError {
  constructor(public challenge: string | null) {
    super("This connection needs to be renewed by the page's owner.");
  }
}

type Rpc = { result?: any; error?: { code?: number; message?: string; data?: any } };

export async function listTools(env: Bindings, server: McpServer): Promise<McpTool[]> {
  const tools: McpTool[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < MAX_TOOL_PAGES && tools.length < MAX_TOOLS; i++) {
    const result = await request(env, server, "tools/list", cursor ? { cursor } : {});
    if (!Array.isArray(result.tools)) throw new UpstreamError("The server did not list its tools.");
    for (const t of result.tools) {
      const paramHeaders = readParamHeaders(t?.inputSchema);
      if (typeof t?.name !== "string" || !t.name || t.name.length > 128 || !paramHeaders) continue;
      tools.push({
        name: t.name,
        description: String(t.description ?? "").slice(0, 300),
        read_only: t.annotations?.readOnlyHint === true,
        param_headers: paramHeaders,
      });
    }
    cursor = typeof result.nextCursor === "string" ? result.nextCursor : undefined;
    if (!cursor) break;
  }
  return tools.slice(0, MAX_TOOLS);
}

// Returns the tool's structured result, its JSON text parsed, or { text }.
export async function callTool(
  env: Bindings,
  server: McpServer,
  tool: McpTool,
  args: Record<string, unknown>
): Promise<unknown> {
  const headers: Record<string, string> = { "Mcp-Name": headerValue(tool.name) };
  for (const [path, name] of Object.entries(tool.param_headers)) {
    const v = path.split("\n").reduce<any>((o, k) => (o && Object.hasOwn(o, k) ? o[k] : undefined), args);
    if (["string", "number", "boolean"].includes(typeof v))
      headers[`Mcp-Param-${name}`] = headerValue(String(v));
  }
  const result = await request(env, server, "tools/call", { name: tool.name, arguments: args }, headers);
  if (result.resultType === "input_required")
    throw new UpstreamError("The tool asked for more input, which a page can't give.");
  if (result.isError) throw new UpstreamError("The tool reported an error.");
  if (result.structuredContent !== undefined) return result.structuredContent;
  const texts = (Array.isArray(result.content) ? result.content : [])
    .filter((b: any) => b?.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text as string);
  const parsed = texts.map((t: string) => {
    try {
      return JSON.parse(t);
    } catch {
      return { text: t };
    }
  });
  return parsed.length === 1 ? parsed[0] : parsed;
}

async function request(
  env: Bindings,
  server: McpServer,
  method: string,
  params: Record<string, unknown>,
  extra: Record<string, string> = {}
): Promise<any> {
  const res = await post(env, server, { "MCP-Protocol-Version": MODERN, "Mcp-Method": method, ...extra }, {
    jsonrpc: "2.0",
    id: 1,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": MODERN,
        "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  });
  const rpc = parseRpc(res);
  const code = rpc?.error?.code;
  const olderOnly = code === -32022 && !rpc?.error?.data?.supported?.includes?.(MODERN);
  const refused = [400, 404, 405, 406, 422].includes(res.status);
  if (olderOnly || (refused && !MODERN_ERRORS.includes(code as number)))
    return legacyRequest(env, server, method, params);
  return unwrap(res, rpc);
}

async function legacyRequest(
  env: Bindings,
  server: McpServer,
  method: string,
  params: Record<string, unknown>
): Promise<any> {
  const hello = await post(env, server, {}, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: LEGACY, capabilities: {}, clientInfo: CLIENT_INFO },
  });
  const init = unwrap(hello, parseRpc(hello));
  const headers: Record<string, string> = {
    "MCP-Protocol-Version": headerValue(String(init.protocolVersion ?? LEGACY)),
  };
  const session = hello.headers.get("mcp-session-id");
  if (session) headers["Mcp-Session-Id"] = session;
  await post(env, server, headers, { jsonrpc: "2.0", method: "notifications/initialized" });
  const res = await post(env, server, headers, { jsonrpc: "2.0", id: 1, method, params });
  return unwrap(res, parseRpc(res));
}

async function post(env: Bindings, server: McpServer, headers: Record<string, string>, body: unknown) {
  const res = await safeFetch(
    env,
    server.url,
    {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "User-Agent": "htmlbin/1.0",
        ...server.headers,
      },
      body: JSON.stringify(body),
    },
    { timeoutMs: CALL_TIMEOUT_MS, untilEvent: (t) => findReply(t) !== null }
  );
  if (res.status === 401) throw new McpAuthError(res.headers.get("www-authenticate"));
  // Some servers echo the request. Refuse rather than publish the credential.
  for (const v of Object.values(server.headers)) {
    const credential = v.replace(/^Bearer /, "");
    if (credential.length >= 8 && res.text.includes(credential))
      throw new UpstreamError("The server's reply contained the credential.");
  }
  return res;
}

function parseRpc(res: SafeResponse): Rpc | null {
  if ((res.headers.get("content-type") ?? "").includes("text/event-stream"))
    return findReply(res.text);
  try {
    const v = JSON.parse(res.text);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

// The reply to our one request in an event stream, skipping notifications.
// Null until the whole event has arrived.
function findReply(text: string): Rpc | null {
  const events = text.replace(/\r\n?/g, "\n").split("\n\n");
  for (const event of events.slice(0, -1)) {
    const data = event
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    try {
      const m = JSON.parse(data);
      if (m?.id === 1 && ("result" in m || "error" in m)) return m;
    } catch {}
  }
  return null;
}

function unwrap(res: SafeResponse, rpc: Rpc | null): any {
  if (rpc?.error) throw new UpstreamError("The server refused the request.");
  if (!res.ok) throw new UpstreamError(`The server returned status ${res.status}.`);
  if (!rpc?.result || typeof rpc.result !== "object")
    throw new UpstreamError("The server's reply was not understood.");
  return rpc.result;
}

function headerValue(v: string): string {
  if (/^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/.test(v) && !/^=\?base64\?.*\?=$/.test(v)) return v;
  return `=?base64?${btoa(String.fromCharCode(...new TextEncoder().encode(v)))}?=`;
}

// Argument path (joined with newlines) → header name. Null when the schema
// breaks the spec's rules, in which case the tool must not be used.
function readParamHeaders(schema: any): Record<string, string> | null {
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  const walk = (s: any, path: string[]): boolean => {
    if (!s?.properties || typeof s.properties !== "object" || path.length > 5) return true;
    return Object.entries<any>(s.properties).every(([k, p]) => {
      const name = p?.["x-mcp-header"];
      if (name === undefined) return walk(p, [...path, k]);
      if (
        typeof name !== "string" || !/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(name) ||
        seen.has(name.toLowerCase()) || !["string", "integer", "boolean"].includes(p.type)
      )
        return false;
      seen.add(name.toLowerCase());
      out[[...path, k].join("\n")] = name;
      return true;
    });
  };
  return walk(schema, []) ? out : null;
}

// ───────────────────────────────────────────────────────────────────────
// Sign-in (OAuth 2.1 with PKCE)
// ───────────────────────────────────────────────────────────────────────

export type OAuthClient = {
  issuer: string;
  token_endpoint: string;
  client_id: string;
  client_secret?: string;
  secret_in_body?: boolean;
  resource: string;
};
export type OAuthTokens = { access_token: string; refresh_token?: string; expires_at: number | null };
export type OAuthStart = {
  client: OAuthClient;
  authorize_url: string;
  verifier: string;
  iss_required: boolean;
};

export class SignInError extends Error {}
// The provider no longer accepts the refresh token: only a person can fix it.
export class RefreshRejected extends Error {}

export async function startSignIn(
  env: Bindings,
  serverUrl: string,
  challenge: string | null,
  redirectUri: string,
  state: string
): Promise<OAuthStart> {
  const server = new URL(serverUrl);
  const path = server.pathname === "/" ? "" : server.pathname;
  const hinted = /resource_metadata="([^"]+)"/.exec(challenge ?? "")?.[1];
  const resourceMeta = await firstJson(env, [
    ...(hinted ? [hinted] : []),
    `${server.origin}/.well-known/oauth-protected-resource${path}`,
    `${server.origin}/.well-known/oauth-protected-resource`,
  ]);
  // A server may only ask for tokens meant for itself. Without this check it
  // could name another service and be handed a token for that one.
  const resource = resourceMeta ? String(resourceMeta.resource ?? "") : server.href;
  if (!coversServer(resource, server))
    throw new SignInError("This server's sign-in details name a different service.");
  // Servers from before resource metadata run their own sign-in.
  const issuer = String(resourceMeta?.authorization_servers?.[0] ?? server.origin);
  if (checkUpstreamUrl(issuer, env)) throw new SignInError("This server's sign-in address is not allowed.");

  const as = new URL(issuer);
  const asPath = as.pathname.replace(/\/$/, "");
  const meta = await firstJson(env, [
    `${as.origin}/.well-known/oauth-authorization-server${asPath}`,
    `${as.origin}/.well-known/openid-configuration${asPath}`,
    ...(asPath ? [`${as.origin}${asPath}/.well-known/openid-configuration`] : []),
  ]);
  if (!meta || String(meta.issuer).replace(/\/$/, "") !== issuer.replace(/\/$/, ""))
    throw new SignInError("This server's sign-in service could not be verified.");
  if (!meta.code_challenge_methods_supported?.includes?.("S256"))
    throw new SignInError("This server's sign-in service doesn't support a safe sign-in (PKCE).");
  for (const k of ["authorization_endpoint", "token_endpoint"])
    if (typeof meta[k] !== "string" || checkUpstreamUrl(meta[k], env))
      throw new SignInError("This server's sign-in address is not allowed.");

  const wanted: string | undefined =
    /[\s,]scope="([^"]+)"/.exec(challenge ?? "")?.[1] ??
    (Array.isArray(resourceMeta?.scopes_supported) ? resourceMeta.scopes_supported.join(" ") : undefined);
  const scope =
    wanted && meta.scopes_supported?.includes?.("offline_access") && !wanted.split(" ").includes("offline_access")
      ? `${wanted} offline_access`
      : wanted;

  const client: OAuthClient = {
    issuer: String(meta.issuer),
    token_endpoint: meta.token_endpoint,
    resource,
    ...(await register(env, meta, redirectUri, scope)),
  };
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const url = new URL(meta.authorization_endpoint);
  const query: Record<string, string | undefined> = {
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: redirectUri,
    state,
    code_challenge: base64url(new Uint8Array(digest)),
    code_challenge_method: "S256",
    resource,
    scope,
  };
  for (const [k, v] of Object.entries(query)) if (v) url.searchParams.set(k, v);
  return {
    client,
    authorize_url: url.href,
    verifier,
    iss_required: meta.authorization_response_iss_parameter_supported === true,
  };
}

function coversServer(resource: string, server: URL): boolean {
  try {
    const r = new URL(resource);
    const base = r.pathname.replace(/\/$/, "");
    return (
      r.origin === server.origin &&
      (server.pathname.replace(/\/$/, "") === base || server.pathname.startsWith(`${base}/`))
    );
  } catch {
    return false;
  }
}

// Our client document, served at CLIENT_DOC_PATH. Sign-in services that
// support it identify htmlbin by that URL, so there is nothing to register.
export const CLIENT_DOC_PATH = "/.well-known/oauth-client.json";
export const clientDocument = (publicUrl: string) => ({
  client_id: publicUrl + CLIENT_DOC_PATH,
  client_name: "htmlbin",
  client_uri: publicUrl,
  redirect_uris: [`${publicUrl}/connect/callback`],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
  application_type: "web",
});

async function register(env: Bindings, meta: any, redirectUri: string, scope: string | undefined) {
  if (meta.client_id_metadata_document_supported === true)
    return { client_id: env.PUBLIC_URL + CLIENT_DOC_PATH };
  if (typeof meta.registration_endpoint !== "string")
    throw new SignInError("This server's sign-in service doesn't accept new apps. Use an API key instead.");
  const { client_id: _, ...doc } = clientDocument(env.PUBLIC_URL);
  const res = await safeFetch(env, meta.registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ ...doc, redirect_uris: [redirectUri], ...(scope ? { scope } : {}) }),
  });
  const reply = res.ok ? tryJson(res.text) : null;
  if (typeof reply?.client_id !== "string")
    throw new SignInError("This server's sign-in service refused to register htmlbin.");
  return {
    client_id: reply.client_id as string,
    ...(typeof reply.client_secret === "string" ? { client_secret: reply.client_secret as string } : {}),
    secret_in_body: reply.token_endpoint_auth_method === "client_secret_post",
  };
}

export async function redeemCode(
  env: Bindings, client: OAuthClient, code: string, verifier: string, redirectUri: string
): Promise<OAuthTokens> {
  const { tokens } = await tokenRequest(env, client, {
    grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri,
  });
  if (!tokens) throw new SignInError("The sign-in could not be completed. Start again.");
  return tokens;
}

export async function refreshTokens(
  env: Bindings, client: OAuthClient, refreshToken: string
): Promise<OAuthTokens> {
  const { tokens, error } = await tokenRequest(env, client, {
    grant_type: "refresh_token", refresh_token: refreshToken,
  });
  if (tokens) return { ...tokens, refresh_token: tokens.refresh_token ?? refreshToken };
  if (["invalid_grant", "invalid_client", "unauthorized_client"].includes(error ?? "")) throw new RefreshRejected();
  throw new UpstreamError("The connection could not be renewed. It will be tried again.");
}

async function tokenRequest(
  env: Bindings, client: OAuthClient, params: Record<string, string>
): Promise<{ tokens: OAuthTokens | null; error?: string }> {
  const body = new URLSearchParams({ ...params, client_id: client.client_id, resource: client.resource });
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
    "User-Agent": "htmlbin/1.0",
  };
  if (client.client_secret && client.secret_in_body) body.set("client_secret", client.client_secret);
  else if (client.client_secret)
    headers.Authorization = `Basic ${btoa(
      `${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`
    )}`;
  const res = await safeFetch(env, client.token_endpoint, { method: "POST", headers, body: body.toString() });
  const reply = tryJson(res.text);
  const token = reply?.access_token;
  if (!res.ok || typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token))
    return { tokens: null, error: typeof reply?.error === "string" ? reply.error : undefined };
  const life = Number(reply.expires_in);
  return {
    tokens: {
      access_token: token,
      ...(typeof reply.refresh_token === "string" ? { refresh_token: reply.refresh_token } : {}),
      expires_at: life > 0 ? Date.now() + life * 1000 : null,
    },
  };
}

async function firstJson(env: Bindings, urls: string[]): Promise<any | null> {
  for (const url of urls) {
    try {
      const res = await safeFetch(env, url, { headers: { Accept: "application/json" } });
      const v = res.ok ? tryJson(res.text) : null;
      if (v && typeof v === "object") return v;
    } catch (e) {
      if (!(e instanceof UpstreamError)) throw e;
    }
  }
  return null;
}

function tryJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
