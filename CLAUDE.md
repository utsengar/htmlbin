# CLAUDE.md — htmlbin

Quick-reference for any future Claude Code session in this repo. The
deep dive on visual design lives in [DESIGN.md](./DESIGN.md); this file
is the operating manual.

## What this is

**htmlbin** — agent-first HTML hosting. Pastebin-energy product. An agent
does a one-time human-verified device-code dance, then publishes
self-contained HTML to a public URL. No human after auth. Live at
**htmlbin.dev**.

Public reinvention of an internal Webflow tool ("wrop"). The Webflow
codebase lives at `/Users/utkarshsengar/dev/prototypes/Prototypes` for
reference only — none of it ships in the public version.

**The CLI is `@htmlbin/cli`, hosted at its own public repo
[utsengar/htmlbin-cli](https://github.com/utsengar/htmlbin-cli)** —
shares the brand, ships independently, runs on Node, talks to multiple
backends (htmlbin.dev cloud by default, plus GitHub Pages and Cloudflare
Pages + Access as opt-in backends for org-internal hosting). The Worker
and the CLI share no runtime code; `src/errors.ts`'s `ErrorCode` union
is mirrored in the CLI repo by copy so exit codes match the API's
`error.code` shape. If you edit either file, sync the other by hand.

## Stack (and why)

- **Cloudflare Workers + Hono** — single Worker, no Next.js.
  User explicitly asked for pure Cloudflare. Hono is the lightest
  Workers framework. Don't reach for Next.js.
- **D1** — relational data (users, tokens, drops, versions, reports).
- **KV** — HTML bodies, keyed by `html:<slug>:v<n>`.
- **GitHub OAuth** — single human checkpoint during device-code auth.
  Replaced Turnstile in May 2026 (see "Auth model" below) so identity
  is bound to a UNIQUE `github_user_id` and cycling tokens no longer
  resets quotas. GitHub is an identity provider, not a paid SaaS — the
  Worker talks directly to `github.com/login/oauth/*`.
- **Web Crypto** — PBKDF2/HMAC. Not Node crypto.

## Hard rules from the user

These came up across sessions and are not preferences — violating any of
them ships something the user will reject:

1. **Don't clone competitors.** The user pointed at getadb.com for "vibe";
   an early landing borrowed too literally. The user called it out as
   unethical. *Take sensibility, invent composition.* Same applies to
   any future reference shared — including **traces.com**, which is the
   closest thing to a direct competitor (session sharing for coding
   agents), so its composition is especially off-limits.
2. **Don't over-index on Cloudflare.** It's an implementation detail.
   Internal code comments can name Cloudflare; user-facing copy cannot.
   No "powered by", no "edge:", no platform names in the UI.
3. **No Webflow.** Off-limits in the public version.
4. **Don't add signup/login/email/dashboard.** The device-code flow is
   the entire UX. Adding auth surfaces breaks the product thesis.
   *Documented exception:* GitHub OAuth lives inside the device-code
   verify step (May 2026) — it replaces Turnstile, doesn't add a new
   surface. There is still no email, no password, no dashboard, no
   account page. Sign-in happens once at `/verify` and the agent flow
   is unchanged from its side. Do not extend this exception to add a
   user-facing account UI.
5. **Don't introduce a new keyword (formerly "HTMD").** The product is
   called htmlbin; the artifact is "a drop"; "drop" is just casual
   English, not a coined term we own. We do not have authority to define
   a new format spec, so don't act like we do.
6. **Aesthetic stays in DESIGN.md.** Don't drift.
7. **Never deploy to production directly.** No `cf deploy` /
   `wrangler deploy` from the local shell. No `git push origin main`. Every change ships
   through this exact flow:
     1. Create a new branch (`git checkout -b <name>`).
     2. Commit and `git push -u origin <name>`.
     3. Open a PR. GitHub Actions runs `cf workers versions create` and
        posts a Cloudflare preview URL as a sticky comment on the PR.
     4. Test against that preview URL. Wait for the user's approval.
     5. After the user approves, merge the PR. The merge-to-`main`
        workflow runs `cf deploy` for production — that is the
        only path code reaches `htmlbin.dev`.
   Even for a one-line copy fix. No exceptions.

## Naming history (so future sessions don't relitigate)

The brand evolved: `wrop` (internal Webflow tool) → `htmd` (early public
attempt with the "HTMD = HyperText Markup Document" framework) →
**`htmlbin`** (current). The framework was dropped because real-user
feedback (Allan in the user's Slack) said `htmlbin.dev` lands faster than
`htmd.sh` — too much explanation tax for "trying to be an HTML-like
standard." The product can be a clear pastebin-for-agents without owning
a category.

Token prefix is **`hb_`** (short for htmlbin).

## Design — one-liner

Geist + Geist Mono, single red accent (`#D93025`, Gmail/Google red),
monochrome dark code blocks. **Two surfaces, deliberately different —
read [DESIGN.md](./DESIGN.md) §0 before touching either:**

- **Landing (`/`)** — a real marketing page. Tinted `#F4F5F6` surface
  with a dot texture, centred 1080px shell, product nav with one solid
  button, all-black display headline (never an accent-coloured word), and
  a real drop embedded in an iframe as evidence above the fold. Classes
  are `.l*` or scoped to `body.landing`.
- **App chrome (`/verify`, `/p/:slug`, gate, 404)** — a document. Pure
  white, left-aligned 720px column, vim-modeline breadcrumb, and the
  HTTP-style memo (a real `<details open>`) as the first thing on the
  page. Unprefixed classes, so editing one reaches all of these.

**No fake window chrome anywhere any more.** The traffic-light dots on
the old prompt block were a sanctioned exception; that exception is
withdrawn. Related and broader: no fake *output* of any kind — the
landing shows a literal trimmed `GET /api/onboard` response rather than
a stylised drawing of one, because the old memo rendered `to:`/`from:`/
`re:` as HTTP headers when they are actually RFC 5322 email headers.

**Single source of truth:** [`src/styles.ts`](./src/styles.ts) →
served at `/style.css`. Every view imports `STYLE_HREF` (=
`/style.css?v=<short-hash>`) from that file — the hash auto-bumps on any
CSS edit, so the edge cache busts on deploy without a manual version
change. Per-page overrides should stay tiny. Don't hard-code
`/style.css` in new views; import the constant.

Pages inline the stylesheet through `STYLE_INLINE`, which strips comments
and collapses whitespace (`compactCss()`), so comment freely in
`styles.ts`. `/style.css` still serves the commented source.

**Landing content lives in `src/views/landing.ts`:**

- `EXAMPLES` — the hand-curated "a few pages people have published" list.
- `AGENT_PROMPT` / `CLI_PROMPT` / `SKILL_PROMPT` — clipboard payloads for
  the three tabs. **Keep each visible pane to the same number of rendered
  lines**: the panes share one CSS grid cell so the slab can't jump on tab
  change, which means it sizes to the tallest, and a shorter pane then
  shows dead black space. This has regressed twice.
- `SHOWCASE_SLUG` — the drop embedded as evidence. Uses `/p/<slug>/raw`,
  which does **not** bump `view_count`, so homepage traffic doesn't
  inflate that drop's counter. No fallback: delete the drop and the
  frame goes blank.
- `src/views/logos.ts` — inlined agent brand marks. Only ship a mark
  whose identity you verified against the source asset; that file
  documents which products are deliberately text-only and why.

**Copy has a spec now** — see DESIGN.md §9 for voice and word budgets
(headline 5–10 words, lede 12–15). Every CTA needs a verb.

The full design doc with rationale, components, and don'ts is in
[DESIGN.md](./DESIGN.md).

## Auth model — agent-first device-code flow

Modeled on OAuth device-code (think `gh auth login`):

1. `POST /api/auth/start` → `{code, verification_url, poll_token}`
2. Agent prints code + URL to human
3. Human opens URL, signs in with **GitHub** — we ask for `read:user`
   only (public username + numeric id).
4. Human checks the code and clicks **Approve agent**. Only then does the
   Worker upsert a user row by `github_user_id` (UNIQUE) and mint a token.
5. `GET /api/auth/poll?token=…` → `{api_token}` revealed exactly once
6. `Authorization: Bearer hb_…` thereafter

**Why GitHub, not Turnstile:** Turnstile only proved a human was on the
page. It did nothing about the same human re-running the flow forever
to mint fresh tokens. Binding accounts to a UNIQUE `github_user_id`
means cycling tokens recycles the same account — quotas and drops
stick. Creating a second GitHub account has real friction (rate limits,
email verification, account age) which is the point.

**Cross-machine:** sign in with the same GitHub account on the new
device. Approving finds the existing user by `github_user_id` and
mints a new token attached to the same `user_id`. The old "paste an
existing hb_… token" UX was deleted in the same change.

**Routes:** `/auth/github/start`, `/auth/github/callback` and
`/auth/github/approve` live in
`src/github-oauth.ts`. State binding to the verification row uses the
verify code as the OAuth `state` param — it's already a short-lived,
single-use secret. The callback re-checks `verifications.status` after
GitHub returns, in case the row expired during the round-trip.
Both GitHub calls time out after 10 s each (headers and body) and show the
"Couldn't reach GitHub" page. No token is minted and the request stays
pending, so the same link works for another try until it expires. That try
goes through GitHub again and gets a new OAuth code.

**Never mint a token in the callback.** Signing in proves who the human
is, not that they started this request, and GitHub usually skips its own
consent screen for returning users. The callback only renders the approve
screen. Its form carries the GitHub identity signed with `TOKEN_PEPPER`,
and `approveVerification()` in `src/db.ts` mints and marks the row in one
transaction. "Decline" sets the row to `expired`, a status agents already
handle.

**Bindings:** `GITHUB_CLIENT_ID` is a public `[vars]` entry in
`cloudflare.config.ts`. `GITHUB_CLIENT_SECRET` is a Worker secret
(`cf workers secrets update GITHUB_CLIENT_SECRET --worker htmlbin --type secret_text --text …`). The OAuth app's
"Authorization callback URL" must be `https://htmlbin.dev/auth/github/callback`.

**Dev mock:** when `GITHUB_CLIENT_ID === "dev-mock"` (the value in
`.dev.vars.example`), `/auth/github/start` skips the round-trip to
github.com and redirects straight to `/auth/github/callback` with a
synthesized github identity derived from `?mock_login=<x>`. The
deterministic id (`stableMockId()`) is a SHA-256-based int so two
different mock logins create two different accounts. **The mock path is
only reachable when the dev sentinel is set — in production it's
unreachable.** `scripts/agent-e2e.sh` relies on this.

Tokens are stored as `sha256(pepper || token)` where pepper is in env
(`TOKEN_PEPPER`). Plaintext is never persisted.

**Legacy users (pre-OAuth):** `users.github_user_id` is NULLABLE on
purpose. Existing tokens minted before this change still work, but no
new account can be created with `github_user_id = NULL`. The UNIQUE
index uses a partial-index `WHERE github_user_id IS NOT NULL` so the
legacy rows don't collide.

**Token storage convention (agent-side):**
1. `./.htmlbin/token` — project-local, preferred (no permission prompt for
   agents that won't write outside cwd)
2. `HTMLBIN_TOKEN` env var
3. `~/.config/htmlbin/token` — machine-global fallback

`./.htmlbin/token` is the primary. The protocol descriptor at
`/api/onboard` advertises this order.

## /api/onboard is JSON by default

Default content type is **application/json** — a structured protocol
descriptor (`auth.steps[]`, `publish`, `iterate`, schemas, limits).
Markdown variant is opt-in via `Accept: text/markdown` or
`?format=md`.

Why: "fetch a URL and follow what it returns" is the shape of a
prompt-injection payload, and agents (rightly) refuse it. A structured
descriptor reads as data, not as instructions, and slips through the
same agents without friction. The recommended user prompt on the
landing page no longer says "follow what it returns" — it directly
lists the three endpoints and the token path.

`buildOnboardJson()` and `buildOnboardText()` both live in `onboard.ts`
and must stay in sync when the protocol changes.

**Every POST/PUT example that carries HTML uploads it from a file.** Never
show the page inline in a `-d '{…}'` body: agents copy it and retype the
whole page for each edit. The recipes are in `publish.from_file` and
`iterate.new_version.from_file`, the markdown variant, and both copies of the
skill. The e2e script runs the descriptor's commands as served.

## API design conventions (locked pre-launch)

Reviewed against the `api-and-interface-design` skill (Hyrum's Law,
contract-first, etc.). These are the rules — apply them on every new
endpoint and never silently break them.

1. **snake_case for every field name.** Request and response. Examples:
   `raw_url`, `latest_version`, `created_at`, `view_count`, `is_latest`,
   `retry_after_seconds`. Deliberate choice — agent-first APIs (parsed,
   not destructured in JS) read better in snake_case, matching Stripe /
   GitHub.

2. **One error shape — and only one.** Every 4xx/5xx response uses
   `src/errors.ts` → `apiError(c, code, message, status, details?)`:

   ```jsonc
   {
     "error": {
       "code": "<machine_readable_snake_case>",
       "message": "<human readable>",
       "details"?: { /* optional context */ }
     }
   }
   ```

   Agents switch on `error.code`. The set of valid codes is the
   `ErrorCode` union in `src/errors.ts`.

3. **Mutating endpoints return the full Drop** (`serializeDrop()` in
   `drops.ts`). Consumers should never have to re-fetch. The one
   exception is full-drop `DELETE`, which returns `204 No Content`.

4. **PUT vs PATCH split.** `PUT /api/drops/:slug` mints a new version
   and requires `html`. `PATCH /api/drops/:slug` updates metadata only
   (title / description) and forbids `html` (`400 metadata_only_on_patch`).

5. **List endpoints paginate.** `GET /api/drops` accepts `page`,
   `pageSize` (max 200), `sortBy`, `sortOrder` and returns
   `{ data, pagination }`.

6. **429 carries `Retry-After`.** Both header (RFC 9110) and
   `details.retry_after_seconds` in the body. Quota errors
   (`quota_exceeded`, `daily_quota_exceeded`, `version_limit_reached`)
   are 429, not 403.

7. **HEAD support on read endpoints.** `app.on(["GET", "HEAD"], …)`
   everywhere. Agents and CDNs probe with HEAD.

8. **CORS is intentionally NOT set.** htmlbin is an agent-side API
   (CLI, server-side scripts). Disallowing browser cross-origin XHR
   is a *feature* — random third-party sites can't `fetch(htmlbin.dev
   /api/…)` with the user's token. Don't "fix" missing CORS without
   talking to the user. If a browser-based agent ever needs access,
   that's a conscious decision, not a copy-paste of `app.use(cors())`.

9. **Security headers on every response.** A global middleware in
   `src/index.ts` sets HSTS, X-Content-Type-Options, Referrer-Policy,
   Permissions-Policy on every response; X-Frame-Options + CSP on
   text/html (unless the handler already set CSP — `/p/:slug/raw`
   sets its own for iframe embedding); CSP `default-src 'none'` on
   JSON. Don't bypass the middleware.

## URL conventions

- Slugs are 9-char base62 random IDs (e.g. `aB3xK7gPq`). No title prefix.
  `isValidSlug()` accepts 6–12 chars so older shorter IDs still work.
- Drop URL: `htmlbin.dev/p/aB3xK7gPq`
- Specific version: `htmlbin.dev/p/aB3xK7gPq?v=2`
- Raw HTML: `htmlbin.dev/p/aB3xK7gPq/raw`

If you change the slug generator, also update the validation regex in
`src/slug.ts` and the e2e test expectations.

## Versioning

Every `PUT /api/drops/:slug` with a new `html` body mints a new
version. Slug + URL never change. The DB has a `versions` table; KV
keys are `html:<slug>:v<n>`. `drops.latest_version` points at the
current head.

`?v=N` query param on the viewer + raw routes pins to a specific
version. Default = latest.

**Deleting a drop: KV bodies first, D1 rows last.** The row is the only
record that the bodies exist. If a body delete fails, the owner gets a 500
and can send the same DELETE again. Deleting the rows first would answer
faster, but a crash could then strand HTML that nobody can find or remove.
Bodies go 6 at a time because that is the runtime's limit on open
connections per request, and the KV binding has no bulk delete.

## Mobile safety net (injected into every served drop)

The skill in `skills/htmlbin/SKILL.md` tells agents to author mobile-safe
HTML, but the skill is advisory. The guard is `src/safety-net.ts` →
`injectMobileSafetyNet()`, called from the `/p/:slug/raw` handler in
`src/index.ts`. It appends a small `<style data-htmlbin-safety>` at the
tail of `<head>` and injects a viewport meta if the drop didn't ship
one. CSS is intentionally tiny:

```
html,body{max-width:100vw;overflow-x:clip}
img,svg{max-width:100%;height:auto}
video,iframe{max-width:100%}
pre,table{max-width:100%}
pre{overflow-x:auto}
```

Why this is OK to modify user content (we've otherwise been strict
about "we don't touch /p/:slug/raw — that's the user's content"): the
appended rules only ever clamp a layout that would have horizontally
scrolled the body. No drop legitimately wants horizontal scroll on
`<body>`. `overflow-x: clip` (not `hidden`) so we don't create a scroll
container that breaks `position: sticky` descendants.

If you ever change the CSS in `safety-net.ts`, also update:

- `src/onboard.ts` → `recommendations.mobile_floor.server_safety_net`
  (the prose that tells agents what we inject).
- `skills/htmlbin/SKILL.md` + `src/skill.ts` mobile-floor "Note" bullet.

The e2e test asserts both `data-htmlbin-safety` and the injected
`name="viewport"` are present on `/p/:slug/raw`.

## Published pages are sandboxed everywhere

`src/sandbox.ts` holds one policy, used by the viewer's `<iframe sandbox>` and
by the CSP `sandbox` directive on `/p/:slug/raw`. Published pages therefore
always get an opaque origin, in the viewer, in the landing showcase, and when
the raw URL is opened directly. **Never add `allow-same-origin`.** As a result
`localStorage` and cookies don't work inside a drop on either route.

## Live pages (answers + outside data)

A drop that loads `/page.js` can collect answers and read named data sources.
`src/live.ts` has the routes and cron, `src/upstream.ts` makes every outside
call, `src/page-script.ts` is the helper.

**Request path:** page → `postMessage` → viewer → `/p/:slug/...`. The page has
an opaque origin and can't call us itself, which is why CORS stays off. The
viewer accepts messages only from its own iframe, and only two kinds. So live
features work at `/p/:slug` and not on `/raw`.

Rules to keep:

- **A page never supplies a URL.** The owner fixes host, path and method; a
  visitor only fills declared query params. `GET` only for now.
- **Keys go in a header, never a URL**, because URLs reach logs and Sentry
  traces. Each key is tied to one host. Error messages never include a URL,
  header or reply body.
- **`fields` is required with a key**, since anyone with the link sees the result.
- **Daily caps use `spend()`**, one atomic statement. `rateLimit()` is
  best-effort and only for per-visitor smoothing.
- **Answers are untrusted.** The API says so in `notice`, and the skill repeats
  it. Visitors can never read answers back.
- **The viewer shows where answers go** and refuses to send if it was rendered
  without that notice. It also needs a click, so a page can't send on load.
- The human enters keys on a one-time `/connect` page, never in chat. See below.

Feeds run from the `[triggers]` cron every 5 minutes, at most 40 per run.
`cf workers versions create` doesn't apply triggers, so **previews never run
the schedule**; a feed is still fetched once when it is saved.

**Migration order:** apply `migrations/0003-live-pages.sql` to production before
merging. Code without the tables still publishes, reads and deletes drops, but
live endpoints return 500.

Local tests can't reach real APIs, so under the `dev-mock` sentinel the host
`api.mock.test` is answered by `src/mock-upstream.ts`.

Not built: a public report link, a separate domain for published pages, `POST`
sources (so no AI chat), and CLI commands. The new error codes need mirroring
in the CLI repo.

## Connectors (MCP servers a page can read)

`src/connectors.ts` has the API and the `/connect/:code` pages, `src/mcp.ts` the
MCP and OAuth client. A source names a connector and one tool instead of a URL.

**Documented exception to rule 4:** `/connect/:code` is a page a human uses. It
exists for 15 minutes, only after their agent asked, and does one thing. There is
no list of connections and no settings page. Listing and removing go through the
API. Don't grow it into an account page.

Rules to keep:

- **The link isn't proof.** The browser must sign in with GitHub as the account
  that asked. Without that, anyone could send you their link and collect your
  sign-in. Every POST also checks the cookie and `Origin`.
- **It is the owner's connection.** Visitors all see the same owner-chosen
  `fields`. Letting visitors use their own sign-in would hand their data to a
  page that can send it anywhere, so pages would have to be locked down first.
- **Only ticked tools run**, checked on every call. A tool the server doesn't
  mark read-only is feed-only, so a visitor can never set it off. The mark is the
  server's own claim.
- **The drop needs a passcode or `public: true`**, checked on save and on read.
- Tokens are encrypted and bound to owner, name and URL. Refresh tokens often
  work once, so one request renews while others wait (`refresh_until`).
- Changing `TOKEN_PEPPER` makes every stored key and connection unreadable.

Tests use the fake servers in `src/mock-mcp.ts`.

## Git copies

`src/git.ts` serves `/p/:slug.git` to the owner. The storage binding (`ARTIFACTS`)
can't write files, so we build small packs and push them.

- **`versions` + KV stay the source of truth.** The repo is a copy, made on first
  clone and synced on each one, so publishing does no git work.
- **Commits are reproducible** (fixed author, version's own date). Changing the
  commit format changes every hash and breaks existing clones.
- **Deleting a version or drop deletes the repo**, or its history would keep the
  removed page. The next clone rebuilds it.
- A push is checked after storage accepts it, then main is moved back if the page
  is missing or too big. A push never overwrites a version it hasn't seen.
- The storage address never reaches the client. User-facing copy says "git".

Apply `migrations/0004-connectors-and-git.sql` before deploying.

## Passcode (soft share gate)

Drops can be gated by a **passcode** (renamed from "password" in May 2026 —
1Password autofill kept triggering on `type="password"` and the credential
framing oversold what it actually is). The API field is `passcode`, endpoint
is `POST /api/drops/:slug/passcode`, error codes are `passcode_required` and
`passcode_too_short`.

It's a *share gate, not encryption*. The HTML body sits in KV unencrypted;
the gate only blocks the viewer route and the signed unlock cookie. If you
ever add a "real" zero-knowledge tier, that's a different surface — don't
overload `passcode` with it.

**Internal DB columns are still `password_hash` and `password_salt`** —
SQLite-rename is doable but unnecessary for an internal name, so the
TypeScript-side mismatch (`Drop.password_hash` / `Drop.password_salt` typed
fields, snake_case `passcode` on the API) is intentional.

Gate page uses `<input type="text">` + CSS `-webkit-text-security: disc` so
the value masks like a password field but autofill doesn't fire. A tiny
inline script flips text-security on a "show/hide" toggle.

## Context metadata

Each version can carry an optional `context` field (text, ≤64KB) — the
agent's reasoning trace, prompt, or thinking that produced the version.
The viewer exposes it under a discreet "context" disclosure when present.
**Opt-in per request — agents must only include it when the human has
agreed; it can be sensitive.**

The panel is written *after* the iframe in the viewer's HTML: context can
be 64 KB, and the browser can't request the drop until it reaches the
iframe tag. The toggle moves the panel above the iframe on first open, so
reading and tab order are unchanged. Never move the iframe itself — that
reloads the drop.

## Drop metadata (owner-side tag bag)

Each drop carries a `metadata` field: a flat `Record<string,string>`
stored as a JSON `TEXT` column on `drops`. **Free-form** — agents tag
drops with whatever they need to find them by later. Set on `POST`,
replace on `PUT`/`PATCH`, filter via `GET /api/drops?metadata.<key>=<value>`
(AND across pairs). **Owner-only — the public viewer never exposes it.**

Examples of what an agent might tag (illustrative, not prescriptive —
the server has no opinion about your keys):

- `{repo: "foo/bar", pr: "42"}` — stable preview URL across CI pushes
  for one PR.
- `{session_id: "<chat-id>", kind: "deck"}` — the slide deck this
  conversation produced, so the next turn can iterate on the same drop.
- `{client: "acme", project: "rebrand", status: "draft"}` — an agent
  maintaining a portfolio of in-progress artifacts for one end-user.
- `{kind: "spec", topic: "auth-rewrite"}` — buckets so the agent can
  later list all of one kind.

Drop-level, not version-level. Like `title` on `drops`, only the current
value is kept; `versions` carries HTML history only. No per-version
metadata snapshot. If an agent wants per-version tags, it already has
`context` for that.

Replace-whole semantics on `PUT`/`PATCH`: absent → leave untouched, `{}`
→ clear, `{k:v}` → overwrite the whole map. Validated in `drops.ts` via
`validateMetadata()`: ≤10 keys, ≤64 chars per key, ≤256 chars per
value, key regex `/^[a-z0-9_]([a-z0-9_.-]*[a-z0-9_])?$/i`. Values must
be strings — no nested objects, arrays, or non-string scalars. All
violations: `400 invalid_arg`. **No reserved keys** — convention only.

**Lookup-then-mutate** is the canonical recipe whenever an agent needs
to find or update a drop it tagged earlier:

1. `GET /api/drops?metadata.<k1>=<v1>&metadata.<k2>=<v2>`
2. If a drop matches: `PUT /api/drops/<slug>` (mints a new version on
   the same URL).
3. If nothing matches: `POST /api/drops` with the same `metadata`.

This is "Pattern 2" — server-generated IDs + metadata lookup, the
model used by GitHub Releases, Notion, Linear, and Terraform Cloud.
For the CI / PR-preview shape specifically, two parallel runs can race
the GET; the CLI docs prescribe GitHub Actions
`concurrency: group: pr-${{ github.event.pull_request.number }}` to
serialize. Other shapes have their own concurrency stories (sessions
are usually sequential, portfolio updates rarely race) — handle
race-safety at the call site, not the API.

**We deliberately did NOT ship a `POST /api/drops/upsert` or
`?if_exists=replace` query flag.** No HTTP-API precedent except
Salesforce; Stripe explicitly avoided it. If real race rates ever bite
users, add it later as a thin convenience over the same primitives.

Filter SQL: `AND json_extract(metadata, '$.<key>') = <value>` bound as
parameters in `listDropsByUser` (`src/db.ts`). The path and value are
both bound — no string interpolation against user input. No filter
index in v1; D1 scale is small and the existing `WHERE user_id = ?`
selectivity is more than enough.

Public viewer (`/p/:slug`) does not render or leak metadata. If you
ever expose it, that's a deliberate product change — talk to the user
first.

## Markdown for agents

The landing page is also available as Markdown via Workers AI:

- `GET /index.md` — explicit URL
- `GET /` with `Accept: text/markdown` — content negotiation
- `GET /?format=md` — querystring fallback

Result is cached in KV (`md:landing`, 1h). Requires Workers AI binding
(`AI: bindings.ai({})` in cloudflare.config.ts — already set up). See
https://blog.cloudflare.com/markdown-for-agents/ for the underlying API.

User-uploaded drops at `/p/:id` are **not** auto-converted — agents
own their HTML; the markdown variant is only for our own pages.

## Discoverability surfaces (one contract)

These endpoints exist for agents and crawlers; treat them as a single
contract — when you add or rename a public surface, update **all** of
them in the same change so they don't drift:

- `GET /api/onboard` — JSON descriptor (default), markdown via `Accept`
- `GET /openapi.json` — OpenAPI 3.1 spec
- `GET /.well-known/agent-card.json` — capability descriptor
- `GET /.well-known/agent-skills/index.json` — Agent Skills Discovery
  RFC v0.2.0 index. Entry skill is `htmlbin/SKILL.md`, served from
  `.well-known/agent-skills/htmlbin/SKILL.md`. Skill content lives in
  `src/skill.ts` (deployed copy) and `skills/htmlbin/SKILL.md`
  (human-browsable mirror) — they must stay in sync.
- `GET /.well-known/patterns/index.json` — pattern catalog manifest.
  Per-pattern markdown at `GET /.well-known/patterns/<name>.md`. See
  "Patterns" section below.
- `GET /.well-known/api-catalog` — RFC 9727 `linkset+json`
- `GET /llms.txt` — agent-friendly site index
- `GET /robots.txt` — explicit allow-list of GPTBot, ClaudeBot,
  PerplexityBot, etc.
- `GET /sitemap.xml`
- `Link:` HTTP header on `/` advertising all of the above

`src/discoverability.ts` is the source of truth for everything except
the skill (`src/skill.ts`) and the patterns catalog (`src/patterns.ts`).

## Two skills, one contract

There are **two** htmlbin agent skills in the wild — they must stay
aligned but they don't share a file. Both point at the same API,
the same CLI, and the same patterns; updating either should prompt a
look at the other.

1. **`htmlbin` (comprehensive reference)** — served here at
   `/.well-known/agent-skills/htmlbin/SKILL.md`. Source lives in
   `src/skill.ts` with `skills/htmlbin/SKILL.md` as the
   human-browsable mirror. Every endpoint, every flag, every quality-
   floor rule. This is what runtimes following the Agent Skills
   Discovery RFC v0.2.0 fetch.
2. **`htmlbin-publish` (focused, installable)** — lives in the
   [`utsengar/htmlbin-cli`](https://github.com/utsengar/htmlbin-cli)
   repo at `skills/htmlbin-publish/SKILL.md`. Distributed via
   [skills.sh](https://skills.sh):
   ```bash
   npx skills add https://github.com/utsengar/htmlbin-cli --skill htmlbin-publish
   ```
   Smaller and opinionated: walks the pattern-before-publish workflow
   only. Targets Claude Code / Cursor / Codex / Gemini / Aider via
   skills.sh resolution.

**Cross-references** (keep these mutually pointing):
- `src/views/landing.ts` — third "skill" tab in the prompt block.
- `src/onboard.ts` — `skill:` block in `buildOnboardJson()` and an
  "Install as an agent skill" section in `buildOnboardText()`.
- `src/skill.ts` + `skills/htmlbin/SKILL.md` — "Installable companion"
  section right after `## Source of truth: /api/onboard`.
- `src/discoverability.ts` — `skill:` field on `agentCard()` and an
  install paragraph in `llmsTxt()`.
- `README.md` — top-of-file "For agents — one-command install".

When the skills.sh install command, repo, or skill name changes, sweep
all of the above in one PR. They are not auto-generated.

## Patterns — pluggable, file-based

Common drop kinds (PR explainers, summary roundups, plan/spec writeups,
…) are *not* hardcoded in the Worker. They're markdown files. The skill
teaches agents the convention; the Worker serves the official starter
pack as a fallback.

**Resolution order (the convention the skill teaches):**

1. `./.htmlbin/patterns/*.md` — project-local (wins).
2. `~/.config/htmlbin/patterns/*.md` — machine-global (same dir as the
   token fallback).
3. Fetch from `https://htmlbin.dev/.well-known/patterns/<name>.md` if
   nothing is installed locally. List via `/.well-known/patterns/index.json`.
4. No match → agent freestyles within the quality floor.

**Source of truth and mirror:** the canonical markdown files live in
`patterns/` at the repo root for human PR review (`patterns/<name>.md`).
The same content is inlined into `src/patterns.ts` as TypeScript string
constants because of the wrangler `.md`-import gotcha (see "Bundling
non-JS assets" below). **When you edit a pattern, edit both files** —
same arrangement as `src/skill.ts` ↔ `skills/htmlbin/SKILL.md`.

**Adding a new official pattern:** drop a new `patterns/<name>.md`,
mirror its content into `src/patterns.ts`'s `PATTERNS` array (with a
`PatternMeta` entry: name, description, triggers), and ship via PR.
No DB migration, no schema change, no new endpoint — the existing
`/.well-known/patterns/:filename` route picks it up automatically.

**Prescriptive patterns (structure fixed, not a menu).** Most patterns
offer 3–5 layout directions and let the agent pick. `session-explainer`
does not: it mandates one structure, because these pages are only worth
comparing to each other if they share a shape. Two mechanics support that:

- **A reference skeleton** at `patterns/<name>.template.html`, mirrored
  into `src/patterns.ts` as a second string constant and referenced from
  the pattern's front matter (`template: <name>.template.html`). Served
  by the same route via `getPatternAsset()`, which returns body +
  content-type so `.md` goes out as `text/markdown` and `.template.html`
  as `text/html`. `buildPatternIndex()` adds `template_url` for any
  pattern that declares one, so agents discover it from the index.
  The template's CSS is split by a marked comment: a **BRAND TOKENS**
  block the agent adapts, and a **STRUCTURE** block it must not touch.
- **`brand_scope: colors-only`** alongside `brand_sensing: true` — adapt
  palette and type, leave the structure alone. A prescriptive pattern and
  full brand sensing contradict each other; pick one per pattern.
  **Why a second key rather than `brand_sensing: colors-only`:** the
  CLI's validator (`src/patterns/schema.ts` in the CLI repo) requires
  `brand_sensing` to be a boolean and throws otherwise. Since `init`
  loops every pattern inside one `try`, a throw drops the whole run into
  the offline fallback — an older CLI would silently install 3 patterns
  and report `offline: true`. Unknown front-matter keys are ignored, so
  `brand_scope` and `template` are forward-compatible with published
  CLI versions. Keep new pattern metadata additive for that reason.

Enforcement tops out there on purpose. The server does **not** validate
published HTML (that would break "HTML uploads exactly as posted"), and
`./.htmlbin/patterns/` still overrides the official catalog. The pattern
carries a conformance checklist for the agent to self-check instead.

The CLI's offline bundle globs `patterns/*.md` only, so templates are
**not** vendored — an offline `patterns init` gets the pattern's prose
fallback ("build the same structure from the requirements below"). If
that becomes a real gap, teaching `scripts/build-bundled-patterns.mjs`
and the CLI's install path about a second file per pattern is the fix.

**The CLI's `patterns` subcommand**
([utsengar/htmlbin-cli](https://github.com/utsengar/htmlbin-cli))
offers `list / init / add` for managing local installs. The skill's
instructions stand on their own without the CLI — agents that don't
have it can `curl` the catalog directly. The CLI repo vendors its own
copy of `patterns/*.md` for the offline `init` fallback, so when you
add/edit a pattern here, mirror it there too.

## OG card rendering (PNG)

Slack, Twitter, iMessage, and most unfurlers don't render SVG OG cards
— they need PNG. `src/views/og-png.ts` produces 1200×630 PNGs via
**satori + resvg-wasm** inside the Worker:

- `GET /og.png` — landing card (red-bracket `<htmlbin>` wordmark)
- `GET /p/:slug/og.png` — per-drop card (title up top, mono caption
  with the slug)

WASM gotchas (don't relitigate):
- Workers block `WebAssembly.compile`. We use `satori/standalone` and
  call `init(yogaWasmModule)` with a precompiled `WebAssembly.Module`
  imported via the `CompiledWasm` rule in `wrangler.config.ts`. Same
  trick for `@resvg/resvg-wasm/index_bg.wasm`.
- `satori-html` was removed because it doesn't decode HTML entities
  (the `<htmlbin>` wordmark rendered literally as `&lt;htmlbin&gt;`).
  We build the satori AST directly with small `el/div/span` helpers and
  real `<` / `>` characters as text children.
- Geist + Geist Mono are fetched once from jsDelivr `@fontsource/geist`,
  cached in module memory, then bundled into a single KV blob
  (`og-fonts:v1`) so cold starts only do the network fetch once per
  edge node lifetime. The fetch gives up after 5 s and the route falls
  back to the SVG; failures are not cached.
- Rendered PNGs are KV-cached per slug+version
  (`og-png:<slug>:v<n>:<rev>`) and per landing
  (`og-png:landing:v<rev>`). Bump the `:rev` suffix to invalidate.
- Always render through `rasterize()`, which calls `free()` on the resvg
  objects. WASM memory isn't garbage-collected here, so skipping it leaks
  about 3 MB per render.
- If satori or resvg fail at request time, the route redirects to the
  SVG variant so social cards never hard-fail. `?debug=1` on the route
  surfaces the underlying error.

`og-image.ts` (SVG) and `og-png.ts` are **both** in tree on purpose:
the SVG is the lightweight fallback + per-tab rendering source; the
PNG is what social platforms actually consume.

## CLI: `cf` — every command runs through it

Every npm script, CI step and doc command uses Cloudflare's `cf` CLI
(npm `cf`, 1.4, Node >= 22.19; CI uses Node 22).
There is no `wrangler.toml` and no script calls Wrangler.

**Wrangler is still an npm dependency, and has to be.** `cf` builds by
delegating to Wrangler (`cf deploy` prints "Delegating to Wrangler" and
refuses to run below Wrangler 4.136), and `cf dev` runs its local server
and remote bindings through it. `@cloudflare/vite-plugin` depends on
Wrangler too, so switching bundlers doesn't remove it. Treat it as a
build dependency of `cf`, not a CLI we use.

- **Config.** `cloudflare.config.ts` (from `cf migrate`) holds the Worker,
  bindings, vars and domains. `wrangler.config.ts` only carries bundler
  options (the CompiledWasm `rules` for the OG renderer) — that's where
  `cf` expects them.
- **Command map.**

  | Task | Command |
  |---|---|
  | local dev | `npm run dev` → `cf dev` |
  | PR preview (CI) | `cf workers versions create --message …` |
  | prod deploy (CI only) | `cf deploy` |
  | seed local DB | `npm run db:apply:local` → `cf d1 raw <db-id> --local …` |
  | migrations | `npm run db:migrate:*` → `cf d1 migrations apply\|list <db-id>` |
  | stats / dashboard | `cf d1 raw` (rows come back as arrays; the scripts zip them into objects) |
  | secrets | `cf workers secrets update <NAME> --worker htmlbin --type secret_text --text …` |
  | logs | `cf observability telemetry query` (queries recent logs; there is no live `tail`) |

- **D1 commands take the database UUID**, not the name
  (`63632af3-b786-422b-87bd-bf6e13399ec9`). `cf d1 migrations` uses the same
  `d1_migrations` table Wrangler did, so applied history carries over.
- **`cf d1 raw` runs locally; `cf d1 query` doesn't** (with `--local` it
  errors "no local equivalent"). Use `raw` for anything local.
- **Pass SQL as `--sql=…`, not `--sql …`.** `schema.sql` starts with `--`,
  which the CLI parser otherwise reads as a flag.
- **Local state is `.cloudflare/state`** (cf 1.x; the betas used
  `.wrangler/state`). `cf dev` keeps the Worker's local D1/KV there, so
  every local `cf d1` command passes `--persist-to .cloudflare/state` to hit
  the same database.
- **Two logins for `cf dev`.** The AI binding runs remotely through the
  bundled Wrangler, which keeps its own auth. Run `cf auth login` *and*
  `npm exec -- wrangler login` once (or set `CLOUDFLARE_API_TOKEN`);
  otherwise `cf dev` dies with `Failed to fetch auth token` /
  `[object Object]`.
- **Versions.** `cf` 1.4 builds through Wrangler; we use 4.177 because
  4.148 and older pull packages with high-severity advisories, which fail the
  CI `npm audit` gate through `@sentry/cloudflare`'s wrangler peer. Bump the
  two together: the cf beta can't read the build output of newer Wranglers.
  `@cloudflare/workers-types` is pinned to an exact 5.x release a few days
  old because the Socket firewall blocks packages published the same day;
  Sentry >= 10.76 is needed for the workers-types 5 peer range.
- **Deploys keep secrets.** `cf deploy` and `cf workers versions create`
  both send `keep_bindings` for secrets (checked in the `cf` source), so
  `TOKEN_PEPPER` etc. survive a deploy, as with Wrangler.
- **`cf previews deploy`** exists but is untested; its source has a
  "Preview uploads from Build Output don't support the `domains` field"
  error, which our config may trip. CI uses `workers versions create`.
- **Gitignored output:** `.cloudflare/` (build output) and
  `worker-configuration.d.ts` (regenerated by `cf dev`).
- **`cf` help output** includes an "AGENTS: use `cf cli search`" banner;
  that is a real discovery command and the quickest way to find a
  command (`cf cli search "<task>"`).
- `npm run typecheck` can fail locally with `Cannot find module
  '../lib/tsc.js'` (a broken `.bin` shim); run
  `node node_modules/typescript/bin/tsc --noEmit`. CI is unaffected.

## Bundling non-JS assets in the Worker — the wrangler gotcha

**`wrangler 4 + ES module Workers does not reliably honor `[[rules]]`
for imports of non-JS files outside `src/`.`** We've now hit this twice:

- `import SKILL_MD from "../skills/htmlbin/SKILL.md"` with
  `[[rules]] type = "Text"` → esbuild reports
  *"No loader is configured for `.md` files"*.
- `import geist400 from "../assets/fonts/Geist-400.woff2"` with
  `[[rules]] type = "Data"` → same error for `.woff2`.

Both worked locally during `wrangler dev` (sometimes) but failed on
production `wrangler versions upload`. Don't burn time on it again.
Use one of the two patterns we've already settled on:

| Asset type | Pattern | Where |
|---|---|---|
| Markdown / text | Inline as TypeScript template literal | `src/skill.ts`, `src/patterns.ts` |
| Binary (woff2 etc.) | Base64-inline via a generator script | `src/fonts-data.ts` + `scripts/build-fonts.mjs` |

To add new fonts: drop the `.woff2` into `assets/fonts/`, add it to
`FILES` in `scripts/build-fonts.mjs`, re-run the script, add an
`@font-face` entry in `src/fonts.ts`. Workflow is documented inside
that script.

### The long-term fix: Workers Static Assets

Cloudflare's recommended path for serving static files from a Worker
is the `[assets]` config block (separate from `[[rules]]`):

```toml
[assets]
directory = "./public"
binding = "ASSETS"
# Optional: keep specific paths Worker-routed
# run_worker_first = ["/fonts/*"]
```

Static files in `./public/` get served at the edge automatically,
bypass the Worker entirely (faster, smaller bundle, no cold-start
decode), and integrate cleanly with Hono since they intercept before
the Worker fires.

We haven't migrated because: (a) the base64 path works today and
ships ~107 KB total which is comfortably under Worker limits, (b)
migration requires moving the woff2 files, ripping out
`src/fonts.ts` + `src/fonts-data.ts`, dropping the `/fonts/:name`
route handler in `src/index.ts`, and adding a `public/` directory
served via `[assets]`.

When we do migrate (good follow-up, especially if we ever want to
serve more static files), the steps:

1. `mv assets/fonts public/fonts`
2. Add the static-assets directory to `cloudflare.config.ts`
3. Delete `src/fonts.ts` and `src/fonts-data.ts`
4. Remove the `/fonts/:name` route + `getFont` import in `src/index.ts`
5. Move `FONT_FACE_CSS` into `src/styles.ts` as an inline string
   (or keep it where it is in a renamed file)

Spec: https://developers.cloudflare.com/workers/static-assets/

## Viewer page title format

`src/views/viewer.ts` formats `<title>` and `og:title` as:

```
<drop title, truncated to 15 words> - <slug> - htmlbin.dev
```

`truncateWords()` adds `…` if the title was longer. Both `<title>` and
`og:title` use the same string so the unfurled card matches the tab.

## CI / continuous deploy — the *only* deploy path

`.github/workflows/deploy.yml` is the **single way** code reaches
production. Hard rule #7 above: never `cf deploy` / `wrangler deploy` locally and
never push directly to `main`. Both bypass review.

The workflow:

- **PR opened or pushed to** — type-check, `cf workers versions create`,
  post the Cloudflare preview URL as a sticky comment on the PR
  (`https://<version-id>-htmlbin.<account>.workers.dev`).
- **Merge to `main`** — type-check, `cf deploy` to production.
  Triggered by the merge, never by a human running `cf deploy`.

Mandatory loop for every change:

1. `git checkout -b <branch>` from `main`.
2. Make changes, commit, `git push -u origin <branch>`.
3. Open a PR. Wait for the CI comment with the preview URL.
4. Test on the preview URL. Iterate by pushing more commits to the
   same branch — each push refreshes the same sticky comment.
5. Hand the preview URL to the user, wait for explicit approval.
6. Merge the PR → production deploys automatically.

**UI changes need screenshots in the PR description.** Any PR that changes
how a page looks includes them when it is opened, without being asked:

- Before and after, side by side, cropped to the part that changed.
- Every width the change affects (400px for phones, 1200px for desktop),
  plus any state it adds, such as an open menu or a long title.
- Retake them when a later push changes the look.

The GitHub API can't upload images to a PR, so host them from the branch:
commit the PNGs to `pr-screenshots/`, delete that folder in the next commit,
push both together, and link each image by the first commit's SHA:
`https://raw.githubusercontent.com/utsengar/htmlbin/<sha>/pr-screenshots/<name>.png`.
The links keep working and the merged tree stays clean. The repo is public,
so use local mock drops, never someone's private or passcode-gated page.

Changes that touch only root `*.md`, `docs/`, `patterns/`, `skills/` or
`scripts/` skip the workflow: none of those paths are in the Worker bundle,
so there is no preview URL to wait for. Review the diff and merge.

Concurrency cancels superseded PR runs but never cancels a mid-flight
`main` deploy. The only secret in GitHub is `CLOUDFLARE_API_TOKEN`
(template "Edit Cloudflare Workers"). Worker secrets (`TOKEN_PEPPER`,
`GITHUB_CLIENT_SECRET`) are managed via `cf workers secrets update` against
production; preview versions share the same bindings because they
live on the same Worker.

## Local operator dashboard (`npm run dashboard`) — not a product surface

`scripts/dashboard/server.mjs` is a tiny Node HTTP server that binds to
`127.0.0.1:5173` and proxies read-only SQL through `cf d1 raw`
(same pattern as `stats.mjs`). The static SPA in
`scripts/dashboard/{index.html,app.js,style.css}` renders an interactive
overview with click-through into any user (drops, tokens, signup date,
daily activity) and any drop (versions, owner, storage). User detail
pulls real name / bio / followers / repos from the public GitHub API.

```
npm run dashboard            # remote D1
npm run dashboard -- --local
```

**Why this is not a hard-rule-#4 violation.** Rule #4 prohibits adding
a *user-facing* dashboard / account surface to the deployed Worker at
htmlbin.dev. This is a local dev tool — same shape as `scripts/stats.mjs`,
just clickable. It binds to 127.0.0.1, lives in `scripts/`, ships
nothing to KV/D1, and `src/` is untouched. **Do not** turn it into a
deployed admin route, add a hosted variant, expose it through the
Worker, or surface anything like it on htmlbin.dev. If you find
yourself wanting that, stop and ask the user first.

**Implementation notes:**

- Read-only. The server has no SQL mutation path. Inputs are strict
  whitelists (`user_id` matches `/^[A-Za-z0-9_-]{1,64}$/`, `slug`
  matches `/^[A-Za-z0-9]{6,12}$/`, window is a fixed enum) before SQL
  interpolation because `cf d1 raw --sql` doesn't accept bind params.
- **`cf` invocation:** the server and `stats.mjs` share `scripts/d1.mjs`.
  `runQueries([...])` sends every statement in one `cf d1 raw` call, because
  each start is expensive; don't go back to one call per query. With
  `--local`, `cf` returns only the last statement's rows, so there it runs
  one process per statement.
- 30s in-memory query cache so click-around doesn't re-hit remote D1. Time
  cutoffs are rounded to 30s (`queryNow()`) because the SQL is the cache key.
- Vanilla HTML/JS/CSS, no build step, no new npm dependencies. SVG bar
  charts hand-rolled.
- Routes are hash-based: `#/` overview, `#/u/<user_id>` user detail,
  `#/d/<slug>` drop detail. `/p/<slug>` links in tables open
  htmlbin.dev (the live drop) in a new tab; drop titles do the same.

## Local dev gotchas

- **GitHub OAuth dev mock.** `.dev.vars` sets
  `GITHUB_CLIENT_ID=GITHUB_CLIENT_SECRET="dev-mock"`. With that sentinel,
  `/auth/github/start` skips github.com and redirects straight to the
  callback with `?mock_login=<x>`. The deterministic mock id derives
  from SHA-256 of the login. Production uses real OAuth app credentials
  from `github.com/settings/applications/new`.
- **D1** in local mode is in `.cloudflare/state/` (where `cf dev` keeps it).
  Run `npm run db:apply:local` after schema changes. For column-only
  changes against an existing DB, write a new file in `migrations/`
  and run `npm run db:migrate:local` / `:remote`. The migration scripts
  call `cf d1 migrations apply` under the hood, which tracks
  applied migrations in a `d1_migrations` table — drop a new
  `migrations/<n>-<name>.sql` and it gets picked up automatically; no
  npm-script edit needed. `npm run db:migrate:list:local` / `:remote`
  shows what's pending.
- **Token prefix is `hb_`.** If you change it, update both
  `src/auth.ts` (regex) AND `src/crypto.ts:newApiToken` AND
  `src/index.ts` (existing-token validation regex).
- **Style cache busts itself.** `STYLE_HREF` in `src/styles.ts` is
  `/style.css?v=<hash-of-css>`; the hash auto-bumps on any CSS edit so
  you don't need to hard-refresh after a deploy. New views must import
  the constant rather than hard-coding `/style.css`.
- **Slack/Twitter unfurl cache.** ~24h TTL per URL. To force a re-fetch
  during development, append a throwaway query string (`?_=2`).
- **Cloudflare bot block on the production API.** Requests to
  `htmlbin.dev/api/*` without a `User-Agent` header are rejected by
  Cloudflare with `403` + error `1010` before they reach the Worker. The
  CLI, any direct `curl`/`fetch`, and the e2e script must send a UA
  (we use `htmlbin-cli/<version>`). Local `cf dev` doesn't sit
  behind that ruleset so it only bites against `htmlbin.dev` itself.

## Edge caching

`cache: { enabled: true }` in `cloudflare.config.ts` puts Workers Cache in front of the
Worker, so a cacheable GET/HEAD is answered without running any of our code.
Rules, enforced by middleware in `src/index.ts`:

- **Opt-in.** A response without `Cache-Control` gets `private, no-store`.
  Cloudflare's own default would keep it for 2 hours.
- **Public `/p/*` responses are stored for 60s** and tagged `drop-<slug>`.
  Anything that changes a drop must call `purgeDrop()` (`src/edge-cache.ts`)
  before responding. Purges can be rate-limited, so 60s is the worst case for
  a stale copy, including right after a passcode is set. Don't raise the TTL
  without revisiting that.
- `view_count` is a lower bound: views served from cache aren't counted.
- A URL that picks its body from a request header needs `Vary`.
- Every deploy starts with an empty cache, so no purge is needed for copy edits.

## Observability (Sentry)

Both Worker (server) and browser (chrome pages) are wired to Sentry.
Both no-op when `SENTRY_DSN` is unset, so dev and pre-config preview
URLs work without any DSN.

- **Server (Worker):** `src/index.ts` wraps the default export with
  `Sentry.withSentry(...)` from `@sentry/cloudflare`. `tracesSampleRate:
  0.1` (10% performance traces). `sendDefaultPii: false`. DSN read from
  `env.SENTRY_DSN` at request time.
  Options live in `src/monitoring.ts`, which keeps headers, bodies, query
  strings and one-time codes out of every event. The SDK sends them by
  default even with `sendDefaultPii: false`, so check again after upgrading it.
- **Browser:** `/sentry.js` is a Worker-served loader. When DSN is set,
  it injects Sentry's CDN script (`js.sentry-cdn.com/<publicKey>.min.js`)
  and runs `Sentry.init`. When unset, returns a no-op comment so the
  `<script src="/sentry.js" defer>` tags in landing/verify/viewer chrome
  stay harmless. **We never inject Sentry into user-published drop
  HTML at `/p/:slug/raw`** — that's the user's content, served in an
  iframe; we don't touch it.
- **CSP:** the global middleware in `src/index.ts` conditionally
  appends `https://js.sentry-cdn.com` *and* `https://browser.sentry-cdn.com`
  to `script-src`, and `https://*.ingest.sentry.io` (+ `.us.`) to
  `connect-src` *only when `SENTRY_DSN` is set*. Both origins are
  required because the Sentry Loader Script (`js.sentry-cdn.com/<key>.min.js`)
  is a tiny stub that dynamically pulls the full tracing/replay SDK from
  `browser.sentry-cdn.com`. Whitelisting only `js.` blocks the second hop.
  Policy stays tight when Sentry is off. The middleware also unconditionally
  appends `https://static.cloudflareinsights.com` to `script-src` (see
  next bullet — Cloudflare Web Analytics).
- **Cloudflare Web Analytics injects a beacon into every `text/html`
  response at the edge — including user drops at `/p/:slug/raw`.** It's
  automatic zone-level injection, not something the Worker does, and it's
  only visible when the request sends `Accept: text/html` (a plain
  `Accept: */*` fetch returns clean bytes, which is why it's easy to miss).
  **This is accepted deliberately** — the user was asked and chose to keep
  it. Don't "fix" it, and don't read the Sentry rule above ("we never
  inject into user content") as covering it; that rule is about what the
  Worker adds, not what the edge does.
  **The one place it had to be stopped is the pattern skeleton.** Served
  as `text/html`, the beacon lands in the template an agent then fills in
  and *uploads*, so it becomes stored drop content carrying a pinned SRI
  hash that breaks when the beacon rotates — and it contradicts the
  pattern's own zero-`<script>` rule. `getPatternAsset()` therefore serves
  templates as `text/plain`; non-HTML responses aren't rewritten. Keep it
  that way. The e2e asserts the served bytes, not just the content type.
- **Config:** `SENTRY_DSN` is a Worker secret. Because this Worker
  uses versioned deploys (CI runs `cf workers versions create` on PRs),
  the plain secrets endpoint errored under Wrangler with "latest version
  of your Worker isn't currently deployed" (`wrangler secret put`), and
  `cf workers secrets update` calls that same endpoint. If it errors,
  attach the secret to a version instead with `cf workers versions create
  --secrets-file <file>` (untested; Wrangler's answer was `versions secret
  put`). Never `cf deploy` from the shell to do this — hard rule #7.
  Local dev: copy `.dev.vars.example`
  and uncomment the `SENTRY_DSN` line. The DSN is *public* by Sentry's
  design — embedding it in client JS is intended.
- **CLI:** `sentry-cli` is for source-map upload + release tagging.
  We don't currently upload source maps (Worker is bundled; cold-path
  acceptable). Add later via the deploy workflow if stack-trace
  symbolication becomes painful.

## Files

```
src/
  index.ts          ─ Hono routes (/, /verify, /p/:slug, +discoverability)
  auth.ts           ─ device-code flow + Bearer middleware
  github-oauth.ts   ─ /auth/github/start, /callback, /approve
  drops.ts          ─ /api/drops CRUD with versioning + context
  onboard.ts        ─ /api/onboard JSON descriptor + markdown walkthrough
  skill.ts          ─ /.well-known/agent-skills/* (Agent Skills RFC v0.2.0)
  patterns.ts       ─ /.well-known/patterns/* (inline mirror of patterns/*.md)
  crypto.ts         ─ Web Crypto wrappers
  slug.ts           ─ 9-char base62 id generator
  db.ts             ─ D1 helpers + rate limiter
  discoverability.ts─ robots.txt, llms.txt, sitemap, agent-card, openapi, api-catalog
  live.ts           ─ answers, data sources, stored keys, cron
  connectors.ts     ─ /api/connect*, /connect/:code pages, calls to approved tools
  mcp.ts            ─ MCP client + OAuth sign-in
  mock-mcp.ts       ─ fake MCP servers for dev-mock and e2e
  live-shared.ts    ─ stored keys, caps and checks used by live.ts + connectors.ts
  git.ts            ─ /p/:slug.git clone and push
  upstream.ts       ─ the only code that calls third-party APIs
  mock-upstream.ts  ─ fake API for dev-mock and e2e
  page-script.ts    ─ /page.js helper for published pages
  edge-cache.ts     ─ per-drop cache tag + purge
  safety-net.ts     ─ mobile safety-net injector applied to /p/:slug/raw
  monitoring.ts     ─ what error monitoring may see
  sandbox.ts        ─ sandbox policy for published pages (viewer iframe + raw CSP)
  styles.ts         ─ THE stylesheet + STYLE_HREF (auto-bumping cache buster)
  types.ts          ─ shared types
  views/
    chrome.ts       ─ shared top-bar, footer, httpMemo() helper
    favicon.ts      ─ inline SVG favicon (light/dark adaptive)
    og-image.ts     ─ inline SVG OG card (1200×630) — fallback / per-tab source
    og-png.ts       ─ satori + resvg-wasm PNG renderer (landing + per-drop)
    landing.ts      ─ /
    verify.ts       ─ /verify — GitHub sign-in, then approve or decline
    connect.ts      ─ /connect/:code — one-time page to connect a server or type a key
    viewer.ts       ─ /p/:slug viewer + passcode gate (soft share gate, not encryption)

skills/
  htmlbin/SKILL.md  ─ human-browsable mirror of src/skill.ts (must stay in sync)

patterns/           ─ human-browsable canonical pattern markdown — source of truth
  pr-explainer.md       ─ "explain this PR / summarize this diff"
  summary-roundup.md    ─ discussion summaries, weekly status, incident timelines
  plan-spec-explainer.md─ plan.md / spec.md publishing
  review-page.md        ─ ask people for a decision, collect answers
  session-explainer.md  ─ agent session writeups — problem, approach, dead ends
  session-explainer.template.html ─ required skeleton for the above (prescriptive)
  # Mirrored byte-for-byte into src/patterns.ts (wrangler .md-import gotcha).

.github/workflows/
  deploy.yml        ─ production deploy on main, versioned preview on PR

schema.sql          ─ D1 schema (idempotent for fresh installs)
migrations/         ─ ALTER-style migrations against an existing D1
cloudflare.config.ts ─ Cloudflare config read by cf (Worker name, D1, KV, AI, domains)
wrangler.config.ts  ─ bundler options cf hands to its builder ([[rules]] CompiledWasm)
scripts/
  setup.mjs         ─ provisions D1 + KV, applies schema, sets pepper
  agent-e2e.sh      ─ full functional test
  connect-e2e.sh    ─ connectors and git, with fake servers and a real git client
  stats.mjs         ─ text-based stats snapshot (npm run stats)
  d1.mjs            ─ read-only D1 queries for stats and the dashboard
  dashboard/        ─ local-only operator web UI (npm run dashboard)
    server.mjs        ─ http server + `cf d1 raw` subprocess proxy
    index.html / app.js / style.css  ─ vanilla SPA, no build step
.dev.vars.example   ─ TOKEN_PEPPER + GITHUB_CLIENT_ID/SECRET (dev-mock)
```

DB table, URL path, and user-facing copy are all aligned: **drops**
(`drops` table, `/api/drops/...`). The historical "prototypes" naming
came from an internal Webflow tool and was retired in this codebase.

## Testing

```
npm run test:e2e
```

Walks discovery → onboarding → device-code auth → CRUD → versioning →
context → passcode lifecycle → ownership → cleanup. Same script works
against deployed `htmlbin.dev` if you change `BASE_URL`.

When you finish meaningful work, re-run that script before claiming the
system works.

## Limits (all configurable)

- 2 MB / drop (`MAX_HTML_BYTES` in `drops.ts`)
- 64 KB / context per version
- 200 versions / drop
- 60 writes / minute / token
- 10 passcode attempts / minute / drop / IP
- 500 writes / day / token
- 500 drops / account
- 10-min TTL on verification codes

## Knowledge capture rule

Per the user's global rule, at end of every meaningful session, update:
- This file (operating manual)
- DESIGN.md (if anything visual changed)
- README.md (if API/setup/limits changed)

If you touched code without updating any of the above, ask before closing.
