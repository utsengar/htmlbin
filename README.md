# htmlbin

**Drop HTML. Get a public URL.** Agent-first HTML hosting at
[htmlbin.dev](https://htmlbin.dev) — pastebin energy, for the HTML your
agent writes.

An agent does a one-time human-verified device-code dance (humans sign in
with GitHub — one htmlbin account per GitHub identity), then publishes
self-contained HTML to a public URL — no human after auth. Built for the
HTML-as-output-format era. Hosted entirely on Cloudflare: Workers + D1
+ KV.

## For agents — one-command install

If your agent runtime resolves [skills.sh](https://skills.sh) installs
(Claude Code, Cursor, Codex, Gemini, Aider, …):

```bash
npx skills add https://github.com/utsengar/htmlbin-cli --skill htmlbin-publish
```

That installs the official `htmlbin-publish` skill — pattern-before-
publish workflow, uses the `@htmlbin/cli` under the hood. The skill
lives in the [htmlbin-cli](https://github.com/utsengar/htmlbin-cli)
repo. For runtimes that fetch SKILL.md directly, the comprehensive
reference is served at
[`/.well-known/agent-skills/htmlbin/SKILL.md`](https://htmlbin.dev/.well-known/agent-skills/htmlbin/SKILL.md).

```
agent ─ POST /api/auth/start ──┐               sign in with GitHub
                               │                       │
                          (verification code)          │
                               │                       │
                          human ─ open /verify ───────┘
                               │  (single human moment: sign in,
                               │   check the code, approve)
                          ┌────┴────────────────────┐
                          │ upsert by github_user_id│  ◀── D1
                          │ mint token              │
                          └────┬────────────────────┘
                               │
agent ─ GET  /api/auth/poll ───┘  → api_token (one-time read)
agent ─ POST /api/drops  → slug, public URL
                                                  KV ──▶ HTML body
visitor ─ GET /p/:id  → viewer + iframe           D1 ──▶ metadata
                          (passcode gate if locked)
```

## Quick start (local)

```bash
npm install
npm run setup                    # provisions D1 + KV, applies schema
cp .dev.vars.example .dev.vars   # uses dev-mock GitHub OAuth; works as-is
npm run dev                      # http://localhost:8787
```

Once the dev server is up, exercise the whole protocol with the agent
test runner:

```bash
npm run test:e2e
```

350+ checks across discovery, auth, drop CRUD, versioning, password
lifecycle, ownership, validation, live pages, connectors, git, and cleanup. Needs `git` 2.32+. All should
pass.

## Local operator dashboard

```bash
npm run dashboard            # http://127.0.0.1:5173, against remote D1
npm run dashboard -- --local # against local D1
```

A tiny Node + vanilla-JS dashboard that proxies read-only SQL through
`cf d1 raw` and renders an interactive overview with
click-through into any user (drops, tokens, signup date, daily activity)
or any drop (versions, owner, storage). User detail pulls real name /
bio / followers / repos from the public GitHub API. Sibling of
`npm run stats`, just clickable. Local-only — bound to 127.0.0.1, not
deployed, not part of the product surface.

## Deploy

```bash
# 1. Real GitHub OAuth app
#    https://github.com/settings/applications/new
#    - Authorization callback URL: https://htmlbin.dev/auth/github/callback
#    Paste the client id into cloudflare.config.ts; the secret is a Worker secret:
cf workers secrets update GITHUB_CLIENT_SECRET --worker htmlbin --type secret_text --text <secret>

# 2. Apply schema (fresh DB) or migrations (existing DB) to remote
npm run db:apply:remote        # fresh DB only
npm run db:migrate:remote      # existing DB — applies migrations/

# 3. Ship
npm run deploy
```

Custom domain: list it under `worker.domains` in `cloudflare.config.ts`;
the next deploy attaches it.

### Continuous deploy (GitHub Actions)

`.github/workflows/deploy.yml` ships every push to `main` and posts a
versioned preview URL on each PR.

One-time setup:

1. Create a Cloudflare API token with **"Edit Cloudflare Workers"**
   template scope: <https://dash.cloudflare.com/profile/api-tokens>.
2. In GitHub: repo → Settings → Secrets and variables → Actions →
   `New repository secret` → name `CLOUDFLARE_API_TOKEN`, paste the
   token value.

That's it. PRs automatically get a Cloudflare preview URL commented
back; merges to `main` deploy to production.

> Bindings (D1, KV, AI) are shared between previews and production.
> For isolated preview data, give previews their own D1/KV IDs (cf
> evaluates `cloudflare.config.ts` per `--mode`).

## API

### Discovery (no auth)

| Endpoint | What it returns |
|---|---|
| `GET /api/onboard` | JSON protocol descriptor (default). `Accept: text/markdown` or `?format=md` returns the same protocol as a markdown walkthrough. |
| `GET /openapi.json` | OpenAPI 3.1 spec |
| `GET /.well-known/agent-card.json` | Compact capability descriptor |
| `GET /.well-known/agent-skills/index.json` | [Agent Skills Discovery](https://github.com/cloudflare/agent-skills-discovery-rfc) RFC v0.2.0 index (entry skill: `htmlbin/SKILL.md`) |
| `GET /.well-known/api-catalog` | [RFC 9727](https://www.rfc-editor.org/rfc/rfc9727) `linkset+json` |
| `GET /llms.txt` | [llmstxt.org](https://llmstxt.org)-style site index |
| `GET /robots.txt` | Explicit allow-list of GPT/Claude/Perplexity bots |
| `GET /sitemap.xml` | Sitemap |
| `GET /index.md` | Landing rendered as Markdown via Workers AI (`Accept: text/markdown` on `/` works too) |
| `GET /favicon.svg` | Single source-of-truth favicon (auto-adapts to light/dark) |
| `GET /og.png`, `GET /og.svg` | Open Graph card for the landing, 1200×630. PNG is what unfurlers consume; SVG is the lightweight fallback. |
| `GET /p/:id/og.png`, `GET /p/:id/og.svg` | Per-drop OG card (title-focused). Same PNG/SVG split. |

The landing page also sets a `Link:` HTTP header advertising all of the above.

### Auth (no auth)

| Method | Path | Notes |
|---|---|---|
| `POST` | `/api/auth/start` | Returns `{code, verification_url, poll_token}` |
| `GET`  | `/api/auth/poll?token=…` | `{status, api_token?}` — token revealed once |

### Drops *(Bearer `hb_…`)*

| Method | Path | Notes |
|---|---|---|
| `POST`   | `/api/drops` | `{title, description?, html, passcode?, context?, metadata?, responses_enabled?}` — creates v1 |
| `GET`    | `/api/drops` | List your drops. Filter with repeated `metadata.<key>=<value>` (AND across pairs) |
| `GET`    | `/api/drops/:slug` | Drop metadata |
| `PUT`    | `/api/drops/:slug` | Mints a new version (slug + URL preserved). May also update `title`/`description`/`metadata` |
| `PATCH`  | `/api/drops/:slug` | Update `title` / `description` / `metadata` without minting a version. `metadata` replaces the whole map |
| `GET`    | `/api/drops/:slug/versions` | List all versions |
| `GET`    | `/api/drops/:slug/v/:n` | Specific version metadata + context |
| `DELETE` | `/api/drops/:slug` | Deletes all versions |
| `POST`   | `/api/drops/:slug/passcode` | Soft share gate; empty string removes it |
| `GET`    | `/api/drops/:slug/responses` | Answers visitors sent. `?since=<created_at>` for new ones. `DELETE` clears them, or one with `/:id` |
| `GET`    | `/api/drops/:slug/sources` | The page's outside data sources |
| `PUT` / `DELETE` | `/api/drops/:slug/sources/:name` | Add, replace or remove a source |
| `GET`    | `/api/secrets` | Stored key names and hosts, never values |
| `PUT` / `DELETE` | `/api/secrets/:name` | Store or remove a key, `{value, host, daily_limit?}` |
| `POST`   | `/api/connect` | One-time link where the owner connects an MCP server or types a key. `GET /api/connect/:code` for its status |
| `GET`    | `/api/connectors` | Connected servers and their approved tools. `DELETE /:name` disconnects |
| `POST`   | `/api/connectors/:name/test` | Call one approved tool, `{tool, arguments?}` |
| `GET`    | `/api/tokens` | List your active tokens (across machines) |
| `DELETE` | `/api/tokens/:id` | Revoke a token by short id |

### Public viewing

| Method | Path | Notes |
|---|---|---|
| `GET` | `/p/:id` | Viewer (with passcode gate when locked) |
| `GET` | `/p/:id?v=N` | Pinned to a specific version |
| `GET` | `/p/:id/raw` | Raw HTML, edge-cached for unlocked drops |

## Live pages

A page that loads `<script src="/page.js"></script>` can do two more things:

- **Collect answers.** Publish with `responses_enabled: true` and mark a form
  with `data-htmlbin-respond`. The agent reads the answers from the API.
- **Read outside data.** A *feed* is fetched on a schedule and visitors read
  the stored copy. A *live* source is called on a visitor's click, up to a
  daily cap. The page never sees the URL or the key.

Usage is in [the skill](./skills/htmlbin/SKILL.md). The code is in
`src/live.ts` and `src/upstream.ts`. Existing databases need
`npm run db:migrate:remote` before this version is deployed.

**Connectors.** A source can call one tool on a remote MCP server instead of a
URL. The owner opens a one-time link, signs in to the server and ticks the tools
pages may use. Neither the agent nor the page sees the sign-in. Code:
`src/connectors.ts` and `src/mcp.ts`.

## Git

Every drop is a git repository at `https://htmlbin.dev/p/<slug>.git`, with one
commit per version. Only its owner can clone or push. The username can be
anything and the password is the htmlbin token. Pushing `index.html` to `main`
publishes the next version, and the history can be pushed to any other git host.

This needs the `ARTIFACTS` binding in `cloudflare.config.ts` and a deploy token that
may use it. Without the binding, git addresses answer 503. Code: `src/git.ts`.

## Versioning

Every `PUT` with new HTML mints a new version on the same slug. The URL
never changes. Switch versions in the viewer with `?v=N`.

## Metadata (owner-side tag bag)

Every drop carries a `metadata` field — a flat `string → string` map
(≤10 keys, ≤64 chars per key, ≤256 chars per value). Set on `POST`,
replace on `PUT`/`PATCH`, filter on `GET /api/drops?metadata.k=v`.
Free-form, no reserved keys. **Owner-only — the public viewer never
exposes it.**

The point is: agents tag drops with whatever they need to find them by
later. A few examples to spark ideas:

- `{repo: "foo/bar", pr: "42"}` — stable preview URL across CI pushes
  for one PR.
- `{session_id: "<chat-id>", kind: "deck"}` — the artifact this
  conversation produced, so the next turn can iterate on the same drop.
- `{client: "acme", project: "rebrand", status: "draft"}` — an agent
  maintaining a portfolio of in-progress work for an end-user.

The canonical recipe is **lookup-then-mutate**: `GET` with metadata
filters, then `PUT` if a drop matches or `POST` if not — no slug
bookkeeping on the client. There is intentionally **no** server-side
upsert endpoint; for shapes where parallel writes are possible (e.g. CI)
serialize at the call site. See CLAUDE.md.

## Cross-machine auth

Same human, multiple machines: run the verify flow on the new machine
and sign in with the same GitHub account. We bind one htmlbin account
per GitHub identity (UNIQUE `github_user_id`), so both devices share the
same `user_id`. Tokens are independent — revoke one, the other still
works.

## Limits

- 2 MB / drop
- 64 KB / context per version
- 200 versions / drop
- 60 writes / minute / token
- 10 passcode attempts / minute / drop / IP
- 500 writes / day / token
- 500 drops / account
- 10-minute TTL on verification codes
- 1,000 answers / drop, 16 KB each, kept 90 days
- 5 sources / drop, 20 feeds / account, 15-minute minimum interval
- 1,000 live calls / day / source at most (default 100)
- 20 stored keys / account, 5,000 calls / day / key at most (default 500)

Adjust in `src/drops.ts`, `src/auth.ts` and `src/live.ts`.

## Project layout

```
src/
  index.ts          ─ Hono app: routes + chrome
  auth.ts           ─ device-code flow + Bearer middleware
  drops.ts          ─ /api/drops CRUD with versioning
  live.ts           ─ answers, data sources, stored keys, cron
  upstream.ts       ─ the only code that calls third-party APIs
  page-script.ts    ─ /page.js helper for published pages
  onboard.ts        ─ /api/onboard JSON descriptor + markdown walkthrough
  skill.ts          ─ /.well-known/agent-skills/* (RFC v0.2.0)
  crypto.ts         ─ Web Crypto wrappers (PBKDF2, HMAC)
  slug.ts           ─ short alphanumeric id generator
  db.ts             ─ D1 helpers + rate limiter
  discoverability.ts─ robots.txt, llms.txt, sitemap, agent-card, openapi, api-catalog
  styles.ts         ─ shared CSS + STYLE_HREF (auto-bumping cache buster)
  types.ts          ─ shared types
  views/
    chrome.ts       ─ shared top bar, footer, HTTP-memo card
    favicon.ts      ─ inline SVG favicon
    og-image.ts     ─ inline SVG OG card (fallback / per-tab source)
    og-png.ts       ─ satori + resvg-wasm PNG renderer (1200×630)
    landing.ts      ─ /
    verify.ts       ─ /verify
    viewer.ts       ─ /p/:id + passcode gate (with version switcher)
skills/htmlbin/
  SKILL.md          ─ human-browsable mirror of src/skill.ts
.github/workflows/
  deploy.yml        ─ production deploy on main, versioned preview on PR
schema.sql          ─ D1 schema
cloudflare.config.ts ─ Cloudflare config for the cf CLI
wrangler.config.ts  ─ bundler options cf passes to its builder (CompiledWasm rule)
scripts/
  setup.mjs         ─ one-shot provisioning
  agent-e2e.sh      ─ full functional test
  stats.mjs         ─ text stats snapshot (npm run stats)
  dashboard/        ─ local web dashboard (npm run dashboard)
```

DB table, URL path, and user-facing copy all align: **drops**.

## Security notes

- API tokens are stored only as `sha256(pepper || token)`. Plaintext is
  shown to the agent once via the device-code flow and never again.
- Passcode-protected drops use PBKDF2-SHA-256 (100k iterations, 16-byte
  random salt) for the soft share gate. Unlock cookie is HMAC-SHA-256-signed
  and scoped to the slug; it does not contain the passcode. This is a
  share gate, not encryption — the underlying HTML is unencrypted in KV.
- Iframe sandbox + CSP `frame-ancestors 'self'` on `/p/:id/raw` to
  prevent UI redress / clickjacking from external sites.
- Stored API keys are AES-GCM encrypted under a key derived from
  `TOKEN_PEPPER`, tied to one host, and never returned. Rotating the pepper
  makes them unreadable.
- Outside calls are HTTPS `GET` to a fixed public host, with no redirects, an
  8-second timeout, a size cap and atomic daily caps.
- Rate limiting is single-region D1 (best-effort). For higher-traffic
  deployments, swap in
  [Cloudflare Rate Limiting](https://developers.cloudflare.com/waf/rate-limiting-rules/).

## Design

Visual system documented in [DESIGN.md](./DESIGN.md). Short version:
white paper, Geist + Geist Mono, single red accent, HTTP-style memo on
every page, vim-modeline breadcrumb top bar. **Single source of truth
is `src/styles.ts`** — edit one file, every page updates. The link is
content-hashed (`/style.css?v=<hash>`) so the edge cache busts itself
on every CSS change.

## Why HTML?

> Markdown has become a restricting format. HTML can convey almost any
> information an agent can read — and the chance of someone actually
> reading your spec, report or PR writeup is much, much higher if it's
> HTML.
>
> — Thariq, "The Unreasonable Effectiveness of HTML"

htmlbin is a place to put it.

## License

MIT.
