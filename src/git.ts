// Git access to a drop: `git clone https://htmlbin.dev/p/<slug>.git`.
//
// The drop's stored versions stay the source of truth. The repo is a copy,
// made on the first clone and brought up to date on each later one, so
// publishing never waits for git and a page nobody clones costs nothing.
// One version is one commit, holding index.html. Commits made from the same
// versions always get the same ids, so a repo can be thrown away and rebuilt.
// That is how deleting a version removes it from history.
//
// A push to main becomes the drop's next version. Other files in the push are
// kept in the repo and not served.
//
// Owner only: the password is an API token. Storage is a git service bound as
// ARTIFACTS. It can't write files directly, so we send it small git packs.
// https://developers.cloudflare.com/artifacts/

import type { Bindings, Drop, Variables } from "./types";
import type { Context, Hono } from "hono";
import { hashToken, randomBase62 } from "./crypto";
import { getDrop, getUserByTokenHash, rateLimit } from "./db";
import { purgeDrop } from "./edge-cache";
import { isValidSlug } from "./slug";
import { heldBinds, holdNextVersion, releaseVersion, STILL_HELD } from "./writes";

export const GIT_LIMITS = {
  push_bytes: 10 * 1024 * 1024,
  requests_per_minute: 60,
  requests_per_day: 1000,
} as const;
const MAX_HTML_BYTES = 2 * 1024 * 1024; // same as drops.ts
const MAX_VERSIONS = 200;
// receive() has already counted this push against the write limit.
const NO_GATE = { bucket: "git:none", limit: 1, windowMs: 60_000 };
// Start a new pack once this much is waiting, so long histories fit in memory.
const PACK_BYTES = 8 * 1024 * 1024;
const TOKEN_SECONDS = 300;
const ZERO = "0".repeat(40);
const MAIN = "refs/heads/main";
const AUTHOR = "htmlbin <noreply@htmlbin.dev>";

type Ctx = Context<{ Bindings: Bindings; Variables: Variables }>;
type RepoRow = { slug: string; repo: string; version: number; head: string | null };

// The parts of the binding we use. The published types are behind the runtime.
type GitRepo = {
  createToken(scope: "read" | "write", ttl: number): Promise<{ plaintext: string }>;
  info(): Promise<{ remote: string }>;
  listRefs(o: { prefix: string }): Promise<{ refs: { name: string; hash: string }[] }>;
  readTree(hash: string): Promise<{ name: string; mode: string; hash: string }[] | null>;
  readCommit(hash: string): Promise<{ message: string; committer: { email: string } } | null>;
  readFile(o: { ref: string; path: string }): Promise<Blob | null>;
};
export type GitStorage = {
  create(name: string, o: { setDefaultBranch: string }): Promise<unknown>;
  get(name: string): Promise<GitRepo>;
  delete(name: string): Promise<boolean>;
};

class GitError extends Error {
  constructor(public status: 400 | 403 | 404 | 409 | 413 | 429 | 503, message: string) {
    super(message);
  }
}

export function registerGitRoutes(app: Hono<{ Bindings: Bindings; Variables: Variables }>) {
  const route = (path: string, handler: (c: Ctx, drop: Drop) => Promise<Response>) => async (c: Ctx) => {
    c.header("Cache-Control", "no-store");
    try {
      const drop = await authorize(c);
      return drop instanceof Response ? drop : await handler(c, drop);
    } catch (e) {
      if (!(e instanceof GitError)) {
        console.error("git_failed", path, String(e));
        e = new GitError(503, "Git access is unavailable right now. Try again.");
      }
      const err = e as GitError;
      // git prints a text/plain body to the person.
      return c.text(`${err.message}\n`, err.status);
    }
  };

  app.get("/p/:repo{[A-Za-z0-9]+\\.git}/info/refs", route("refs", async (c, drop) => {
    const service = c.req.query("service");
    if (service !== "git-upload-pack" && service !== "git-receive-pack")
      throw new GitError(403, "This address is for git clients. Run git clone with it.");
    const row = await sync(c.env, drop);
    return forward(c, row, `/info/refs?service=${service}`, service === "git-receive-pack" ? "write" : "read");
  }) as any);

  app.post("/p/:repo{[A-Za-z0-9]+\\.git}/git-upload-pack", route("fetch", async (c, drop) => {
    const row = await getRow(c.env, drop.slug);
    if (!row) throw new GitError(404, "Clone this page first.");
    return forward(c, row, "/git-upload-pack", "read", c.req.raw.body);
  }) as any);

  app.post("/p/:repo{[A-Za-z0-9]+\\.git}/git-receive-pack", route("push", receive) as any);
}

// The drop, if the caller's token owns it. Anything else looks the same as a
// page that doesn't exist, except a missing token, which makes git ask.
async function authorize(c: Ctx): Promise<Drop | Response> {
  if (!c.env.ARTIFACTS) throw new GitError(503, "Git access isn't set up on this server.");
  const header = c.req.header("Authorization") ?? "";
  let token = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
  const basic = /^Basic\s+(\S+)$/i.exec(header)?.[1];
  if (basic) {
    try {
      const decoded = atob(basic);
      token = decoded.slice(decoded.indexOf(":") + 1);
    } catch {}
  }
  const user = token && /^hb_[A-Za-z0-9]+$/.test(token)
    ? await getUserByTokenHash(c.env.DB, await hashToken(token, c.env.TOKEN_PEPPER))
    : null;
  if (!user) {
    c.header("WWW-Authenticate", 'Basic realm="htmlbin: any username, API token as password"');
    return c.text("Sign in with any username and your htmlbin API token as the password.\n", 401);
  }
  const slug = (c.req.param("repo") ?? "").slice(0, -4);
  const drop = isValidSlug(slug) ? await getDrop(c.env.DB, slug) : null;
  if (!drop || drop.user_id !== user.id) throw new GitError(404, "No such page on this account.");
  for (const [bucket, max, ms] of [
    [`git:${user.id}`, GIT_LIMITS.requests_per_minute, 60_000],
    [`gitday:${user.id}`, GIT_LIMITS.requests_per_day, 86_400_000],
  ] as const) {
    const rl = await rateLimit(c.env.DB, bucket, max, ms);
    if (!rl.ok) {
      c.header("Retry-After", String(rl.retryAfter));
      throw new GitError(429, `Too many git requests. Try again in ${rl.retryAfter} seconds.`);
    }
  }
  return drop;
}

// ───────────────────────────────────────────────────────────────────────
// Repo ↔ versions
// ───────────────────────────────────────────────────────────────────────

const getRow = (env: Bindings, slug: string) =>
  env.DB.prepare(`SELECT * FROM git_repos WHERE slug = ?`).bind(slug).first<RepoRow>();

// Only moves forward from the state we read, so two requests can't undo each other.
const moveRow = async (env: Bindings, row: RepoRow, version: number, head: string) => {
  const res = await env.DB.prepare(
    `UPDATE git_repos SET version = ?, head = ? WHERE slug = ? AND repo = ? AND version = ? AND head IS ?`
  ).bind(version, head, row.slug, row.repo, row.version, row.head).run();
  return res.meta.changes === 1;
};

const readHead = async (repo: GitRepo) =>
  (await repo.listRefs({ prefix: MAIN })).refs.find((r) => r.name === MAIN)?.hash ?? null;

// Make the repo hold every version of the drop. Returns the up-to-date row.
async function sync(env: Bindings, drop: Drop): Promise<RepoRow> {
  for (let attempt = 0; attempt < 3; attempt++) {
    let row = await getRow(env, drop.slug);
    if (!row) {
      // The random part means a rebuilt repo never meets its old self.
      const name = `${drop.slug}-${randomBase62(8)}`;
      await env.ARTIFACTS!.create(name, { setDefaultBranch: "main" });
      const res = await env.DB.prepare(
        `INSERT OR IGNORE INTO git_repos (slug, repo, created_at) VALUES (?, ?, ?)`
      ).bind(drop.slug, name, Date.now()).run();
      if (!res.meta.changes) await env.ARTIFACTS!.delete(name); // someone else was first
      row = (await getRow(env, drop.slug))!;
    }
    const repo = await env.ARTIFACTS!.get(row.repo);
    const head = await readHead(repo);
    if (head && head !== row.head) {
      // An earlier request stopped between writing to git and noting it.
      const problem = await adopt(env, drop, row, repo, head);
      if (problem && attempt > 0) await deleteRepo(env, drop.slug); // start over
      continue;
    }
    if (!head && row.head) throw new Error("repo lost its main branch");
    const { results } = await env.DB.prepare(
      `SELECT version, created_at FROM versions WHERE slug = ? AND version > ?
          AND version <= (SELECT latest_version FROM drops WHERE slug = ?) ORDER BY version`
    ).bind(drop.slug, row.version, drop.slug).all<{ version: number; created_at: number }>();
    if (!results.length) return row;
    if (await appendVersions(env, row, repo, head, results)) return (await getRow(env, drop.slug))!;
  }
  throw new GitError(503, "This page is being updated. Try again.");
}

// One commit per version, on top of `head`. False if another request got in first.
async function appendVersions(
  env: Bindings, row: RepoRow, repo: GitRepo, head: string | null, versions: { version: number; created_at: number }[]
): Promise<boolean> {
  // Files the owner pushed alongside index.html carry over.
  const others = head
    ? ((await repo.readTree(head)) ?? []).filter((e) => e.name !== "index.html")
    : [];
  let from = head;
  let parent = head;
  let pack: GitObject[] = [];
  let size = 0;
  for (const [i, v] of versions.entries()) {
    const html = await env.DROPS_KV.get(`html:${row.slug}:v${v.version}`, "arrayBuffer");
    if (!html) throw new GitError(503, "A version of this page isn't readable yet. Try again in a minute.");
    const blob = await gitObject("blob", new Uint8Array(html));
    const tree = await gitObject("tree", treeBytes([...others, { name: "index.html", mode: "100644", hash: blob.hash }]));
    const at = `${Math.floor(v.created_at / 1000)} +0000`;
    const commit: GitObject = await gitObject("commit", utf8(
      `tree ${tree.hash}\n${parent ? `parent ${parent}\n` : ""}author ${AUTHOR} ${at}\ncommitter ${AUTHOR} ${at}\n\nVersion ${v.version}\n`
    ));
    pack.push(blob, tree, commit);
    size += blob.packed.length;
    parent = commit.hash;
    if (size < PACK_BYTES && i < versions.length - 1) continue;
    if (!(await pushRef(repo, from, parent, pack))) return false;
    if (!(await moveRow(env, row, v.version, parent))) return false;
    row = { ...row, version: v.version, head: parent };
    from = parent;
    pack = [];
    size = 0;
  }
  return true;
}

// Bring our records in line with a commit that is already in the repo.
async function adopt(env: Bindings, drop: Drop, row: RepoRow, repo: GitRepo, head: string): Promise<string | null> {
  const commit = await repo.readCommit(head);
  const ours = commit?.committer.email === "noreply@htmlbin.dev" ? /^Version (\d+)$/.exec(commit.message.trim()) : null;
  if (ours && Number(ours[1]) > row.version && Number(ours[1]) <= drop.latest_version) {
    await moveRow(env, row, Number(ours[1]), head);
    return null;
  }
  return publishHead(env, drop, row, repo, head);
}

// ───────────────────────────────────────────────────────────────────────
// Push
// ───────────────────────────────────────────────────────────────────────

async function receive(c: Ctx, drop: Drop): Promise<Response> {
  if (c.req.header("Content-Encoding")) throw new GitError(400, "Compressed pushes aren't supported.");
  const body = await readLimited(c.req.raw.body, GIT_LIMITS.push_bytes);
  const row = await getRow(c.env, drop.slug);
  if (!row?.head) throw new GitError(409, "Clone this page first.");
  // Large pushes begin with an empty request that only checks the password.
  if (new TextDecoder().decode(body) === "0000") return forward(c, row, "/git-receive-pack", "write", body);

  const { commands, capabilities } = readCommands(body);
  const reject = (reason: string) => reportFailure(capabilities, commands.map((x) => x.ref), reason);
  const main = commands[0];
  if (commands.length !== 1 || !main || main.ref !== MAIN) return reject("only main can be pushed");
  if (main.to === ZERO) return reject("main can't be deleted");
  // The page may have been published another way since this clone was fetched.
  if (main.from !== row.head || row.version !== drop.latest_version) return reject("fetch first");
  if (drop.latest_version >= MAX_VERSIONS) return reject(`a page can have ${MAX_VERSIONS} versions`);
  if (!(await rateLimit(c.env.DB, `write:${drop.user_id}`, 60, 60_000)).ok)
    return reject("too many updates, try again in a minute");

  const res = await forward(c, row, "/git-receive-pack", "write", body);
  const reply = await res.arrayBuffer();
  const repo = await c.env.ARTIFACTS!.get(row.repo);
  const head = await readHead(repo);
  if (res.ok && head === main.to) {
    // Finish even if the person interrupts git.
    const work = publishHead(c.env, drop, row, repo, head);
    c.executionCtx.waitUntil(Promise.allSettled([work]));
    const problem = await work;
    if (problem) return reject(problem);
  }
  return new Response(reply, res);
}

// Turn the repo's newest commit into the drop's next version. Returns why not,
// after putting main back where it was.
async function publishHead(env: Bindings, drop: Drop, row: RepoRow, repo: GitRepo, head: string): Promise<string | null> {
  const undo = async (reason: string) => {
    if (row.head) await pushRef(repo, head, row.head, []);
    return reason;
  };
  const file = await repo.readFile({ ref: head, path: "index.html" });
  if (!file) return undo("index.html is missing");
  if (file.size > MAX_HTML_BYTES) return undo("index.html is over 2 MB");
  if (!file.size) return undo("index.html is empty");
  const html = await file.text();
  // Nothing visitors would see changed: keep the commit, skip the version.
  if (row.version && html === (await env.DROPS_KV.get(`html:${drop.slug}:v${row.version}`))) {
    await moveRow(env, row, row.version, head);
    return null;
  }

  // Take a number of our own first (see holdNextVersion), so this HTML can't
  // land under a version that another update commits.
  const now = Date.now();
  const taken = await holdNextVersion(env.DB, now, drop.slug, drop.user_id, NO_GATE).first<{ count: number }>();
  if (!taken) return undo("no such page");
  const version = taken.count;
  if (version > MAX_VERSIONS) return undo(`a page can have ${MAX_VERSIONS} versions`);
  const key = `html:${drop.slug}:v${version}`;
  await env.DROPS_KV.put(key, html);
  // All or nothing, and only on top of the version this push was based on.
  const held = heldBinds(drop.slug, version, now);
  const added = `EXISTS (SELECT 1 FROM versions WHERE slug = ? AND version = ?)`;
  const savedAt = Date.now();
  const saved = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO versions (slug, version, size_bytes, context, created_at)
       SELECT slug, ?, ?, NULL, ? FROM drops WHERE slug = ? AND latest_version = ? AND ${STILL_HELD}`
    ).bind(version, file.size, savedAt, drop.slug, row.version, ...held),
    env.DB.prepare(`UPDATE drops SET latest_version = ?, updated_at = ? WHERE slug = ? AND latest_version = ? AND ${added}`)
      .bind(version, savedAt, drop.slug, row.version, drop.slug, version),
    env.DB.prepare(`UPDATE git_repos SET version = ?, head = ? WHERE slug = ? AND repo = ? AND ${added}`)
      .bind(version, head, drop.slug, row.repo, drop.slug, version),
  ]);
  if (!saved[0]!.meta.changes) {
    await env.DROPS_KV.delete(key);
    return undo("fetch first");
  }
  await releaseVersion(env.DB, drop.slug, version).run();
  await purgeDrop(drop.slug);
  return null;
}

// Remove the git copy, with everything in its history. The next clone builds a
// fresh one from the versions that are left.
// `userId`: only if this account owns the drop.
export async function deleteRepo(env: Bindings, slug: string, userId?: string): Promise<void> {
  if (!env.ARTIFACTS) return;
  // Deleting pages has to keep working before migrations/0004 is applied.
  const row = await getRow(env, slug).catch((e) => {
    if (String(e).includes("no such table")) return null;
    throw e;
  });
  if (!row || (userId && (await getDrop(env.DB, slug))?.user_id !== userId)) return;
  await env.ARTIFACTS.delete(row.repo);
  await env.DB.prepare(`DELETE FROM git_repos WHERE slug = ? AND repo = ?`).bind(slug, row.repo).run();
}

// ───────────────────────────────────────────────────────────────────────
// Talking to git storage
// ───────────────────────────────────────────────────────────────────────

async function remote(repo: GitRepo, scope: "read" | "write") {
  const [{ remote: url }, { plaintext }] = await Promise.all([repo.info(), repo.createToken(scope, TOKEN_SECONDS)]);
  // The password is the part before "?expires=".
  return { url, auth: `Basic ${btoa(`x:${plaintext.split("?")[0]}`)}` };
}

// Pass a git client's request on with a short-lived token of ours. The
// client's own token and the storage address never cross over.
async function forward(
  c: Ctx, row: RepoRow, path: string, scope: "read" | "write", body?: BodyInit | null
): Promise<Response> {
  const { url, auth } = await remote(await c.env.ARTIFACTS!.get(row.repo), scope);
  const headers = new Headers({ Authorization: auth, "User-Agent": "git/htmlbin" });
  for (const h of ["Accept", "Content-Type", "Content-Encoding", "Git-Protocol"]) {
    const v = c.req.header(h);
    if (v) headers.set(h, v);
  }
  const res = await fetch(url + path, { method: c.req.method, headers, body, redirect: "manual" });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`git storage returned ${res.status}`);
  }
  return new Response(res.body, {
    status: res.status,
    headers: { "Content-Type": res.headers.get("Content-Type") ?? "application/octet-stream", "Cache-Control": "no-store" },
  });
}

// Move main from one commit to another, sending the objects it needs.
async function pushRef(repo: GitRepo, from: string | null, to: string, objects: GitObject[]): Promise<boolean> {
  const { url, auth } = await remote(repo, "write");
  const command = pkt(utf8(`${from ?? ZERO} ${to} ${MAIN}\0report-status\n`));
  const res = await fetch(`${url}/git-receive-pack`, {
    method: "POST",
    headers: { Authorization: auth, "Content-Type": "application/x-git-receive-pack-request", "User-Agent": "git/htmlbin" },
    body: concat([command, utf8("0000"), await packFile(objects)]),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`git storage returned ${res.status}`);
  return text.includes(`ok ${MAIN}`) && !text.includes(`ng ${MAIN}`);
}

async function readLimited(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0;
  if (body) {
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        throw new GitError(413, `A push can be ${max / 1024 / 1024} MB at most.`);
      }
      parts.push(value);
    }
  }
  return concat(parts);
}

// ───────────────────────────────────────────────────────────────────────
// Git formats: https://git-scm.com/docs/pack-format, /docs/pack-protocol
// ───────────────────────────────────────────────────────────────────────

type GitObject = { type: "commit" | "tree" | "blob"; hash: string; size: number; packed: Uint8Array };
const TYPE_BITS = { commit: 1, tree: 2, blob: 3 };

const utf8 = (s: string) => new TextEncoder().encode(s);
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => Uint8Array.from(s.match(/../g)!, (x) => parseInt(x, 16));
const sha1 = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-1", b));

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function gitObject(type: GitObject["type"], data: Uint8Array): Promise<GitObject> {
  const zipped = new Response(new Blob([data]).stream().pipeThrough(new CompressionStream("deflate")));
  return {
    type,
    hash: hex(await sha1(concat([utf8(`${type} ${data.length}\0`), data]))),
    size: data.length,
    packed: new Uint8Array(await zipped.arrayBuffer()),
  };
}

function treeBytes(entries: { name: string; mode: string; hash: string }[]): Uint8Array {
  // Git compares names as bytes, with folders as if they ended in "/".
  const key = (e: { name: string; mode: string }) => utf8(/^0?40000$/.test(e.mode) ? `${e.name}/` : e.name);
  const compare = (a: Uint8Array, b: Uint8Array) => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
    return a.length - b.length;
  };
  return concat(
    entries
      .map((e) => ({ e, k: key(e) }))
      .sort((a, b) => compare(a.k, b.k))
      .flatMap(({ e }) => [utf8(`${e.mode.replace(/^0/, "")} ${e.name}\0`), unhex(e.hash)])
  );
}

async function packFile(objects: GitObject[]): Promise<Uint8Array> {
  const unique = [...new Map(objects.map((o) => [o.hash, o])).values()];
  const header = new Uint8Array(12);
  header.set(utf8("PACK"));
  const view = new DataView(header.buffer);
  view.setUint32(4, 2);
  view.setUint32(8, unique.length);
  const body = concat([header, ...unique.flatMap((o) => [entryHeader(o), o.packed])]);
  return concat([body, await sha1(body)]);
}

function entryHeader(o: GitObject): Uint8Array {
  const out: number[] = [];
  let rest = Math.floor(o.size / 16);
  let byte = (TYPE_BITS[o.type] << 4) | (o.size & 15);
  while (rest > 0) {
    out.push(byte | 0x80);
    byte = rest & 0x7f;
    rest = Math.floor(rest / 128);
  }
  return Uint8Array.from([...out, byte]);
}

const pkt = (data: Uint8Array) => concat([utf8((data.length + 4).toString(16).padStart(4, "0")), data]);

function readCommands(body: Uint8Array) {
  const commands: { from: string; to: string; ref: string }[] = [];
  let capabilities = "";
  for (let at = 0; ; ) {
    const len = parseInt(new TextDecoder().decode(body.subarray(at, at + 4)), 16);
    if (len === 0) break;
    if (!(len > 4) || at + len > body.length || commands.length > 20) throw new GitError(400, "That push wasn't understood.");
    const [line, caps] = new TextDecoder().decode(body.subarray(at + 4, at + len)).split("\0");
    if (caps) capabilities = caps;
    const m = /^([0-9a-f]{40}) ([0-9a-f]{40}) (\S+)\s*$/.exec(line!);
    if (!m) throw new GitError(400, "That push wasn't understood.");
    commands.push({ from: m[1]!, to: m[2]!, ref: m[3]! });
    at += len;
  }
  return { commands, capabilities };
}

// Tell the git client no in its own words, so it prints the reason.
function reportFailure(capabilities: string, refs: string[], reason: string): Response {
  const report = concat([
    pkt(utf8("unpack ok\n")),
    ...refs.map((r) => pkt(utf8(`ng ${r} ${reason}\n`))),
    utf8("0000"),
  ]);
  const body = capabilities.includes("side-band-64k")
    ? concat([pkt(concat([Uint8Array.of(1), report])), utf8("0000")])
    : report;
  return new Response(body, {
    headers: { "Content-Type": "application/x-git-receive-pack-result", "Cache-Control": "no-store" },
  });
}
