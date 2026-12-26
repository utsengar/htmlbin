#!/usr/bin/env bash
# End-to-end test as an agent would run it. Exercises every endpoint,
# every state transition, every error path. One pass/fail per check.
#
# Usage: BASE_URL=http://localhost:8787 ./scripts/agent-e2e.sh
set -u
BASE="${BASE_URL:-http://localhost:8787}"
PASS=0
FAIL=0
TMP="$(mktemp -d)"
trap "rm -rf $TMP" EXIT

R="\033[31m"; G="\033[32m"; D="\033[2m"; B="\033[1m"; X="\033[0m"

ok()   { PASS=$((PASS+1)); printf "  ${G}✓${X} %s\n" "$1"; }
fail() { FAIL=$((FAIL+1)); printf "  ${R}✗${X} %s${R} — %s${X}\n" "$1" "$2"; }
section() { printf "\n${B}%s${X}\n" "$1"; }
info()    { printf "    ${D}%s${X}\n" "$1"; }

assert_eq() {
  local got="$1" want="$2" msg="$3"
  if [ "$got" = "$want" ]; then ok "$msg"; else fail "$msg" "got=$got want=$want"; fi
}
assert_contains() {
  local hay="$1" needle="$2" msg="$3"
  if echo "$hay" | grep -q -- "$needle"; then ok "$msg"; else fail "$msg" "missing: $needle"; fi
}
assert_json() {
  local file="$1" jq_filter="$2" want="$3" msg="$4"
  local got
  got=$(jq -r "$jq_filter" < "$file" 2>/dev/null)
  if [ "$got" = "$want" ]; then ok "$msg"; else fail "$msg" "got=$got want=$want"; fi
}

# Pull a hidden field out of the approve form.
form_field() { sed -n "s/.*name=\"$2\" value=\"\([^\"]*\)\".*/\1/p" "$1" | head -1; }

# Submit the approve form the way a browser would. $1 = saved approve page,
# $2 = approve|decline, $3 = output file, $4 = optional login override.
submit_approval() {
  curl -s -o "$3" -w "%{http_code}" -X POST "$BASE/auth/github/approve" \
    --data-urlencode "code=$(form_field "$1" code)" \
    --data-urlencode "github_user_id=$(form_field "$1" github_user_id)" \
    --data-urlencode "github_login=${4:-$(form_field "$1" github_login)}" \
    --data-urlencode "expires_at=$(form_field "$1" expires_at)" \
    --data-urlencode "signature=$(form_field "$1" signature)" \
    --data-urlencode "decision=$2"
}

# ---------------------------------------------------------------------------
section "1. discoverability — what an agent sees first"
# ---------------------------------------------------------------------------
CODE=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/")
assert_eq "$CODE" "200" "GET / returns 200"

LINK=$(curl -sI "$BASE/" | tr -d '\r' | grep -i "^link:" | head -1)
assert_contains "$LINK" "agent-card" "Link header advertises agent-card"
assert_contains "$LINK" "openapi"    "Link header advertises openapi"
assert_contains "$LINK" "llms.txt"   "Link header advertises llms.txt"
assert_contains "$LINK" "describedby" "Link header advertises onboarding (describedby)"

ROBOTS=$(curl -s "$BASE/robots.txt")
assert_contains "$ROBOTS" "GPTBot"    "/robots.txt allows GPTBot"
assert_contains "$ROBOTS" "ClaudeBot" "/robots.txt allows ClaudeBot"
assert_contains "$ROBOTS" "Sitemap:"  "/robots.txt points at sitemap"

LLMS=$(curl -s "$BASE/llms.txt")
assert_contains "$LLMS" "/api/onboard"  "/llms.txt references onboard endpoint"
assert_contains "$LLMS" "## API surface" "/llms.txt lists API surface"

SITEMAP=$(curl -s "$BASE/sitemap.xml")
assert_contains "$SITEMAP" "<urlset" "/sitemap.xml is a urlset"
assert_contains "$SITEMAP" "/api/onboard" "/sitemap.xml lists /api/onboard"

curl -s "$BASE/.well-known/agent-card.json" -o "$TMP/card.json"
jq -e . < "$TMP/card.json" > /dev/null && ok "agent-card.json is valid JSON" || fail "agent-card.json valid" "parse error"
assert_json "$TMP/card.json" '.name' 'htmlbin' "agent-card.name == htmlbin"
assert_json "$TMP/card.json" '.capabilities | length > 0' 'true' "agent-card declares capabilities"
assert_json "$TMP/card.json" '.capabilities[] | select(.id=="publish_html") | .id' 'publish_html' "agent-card has publish_html capability"

curl -s "$BASE/openapi.json" -o "$TMP/openapi.json"
jq -e . < "$TMP/openapi.json" > /dev/null && ok "openapi.json is valid JSON" || fail "openapi valid" "parse error"
assert_json "$TMP/openapi.json" '.openapi | startswith("3.")' 'true' "openapi.json is OpenAPI 3.x"
assert_json "$TMP/openapi.json" '.paths | has("/api/drops")' 'true' "openapi declares /api/drops"
assert_json "$TMP/openapi.json" '.components.securitySchemes.bearerAuth.scheme' 'bearer' "openapi declares bearer auth"

# ---------------------------------------------------------------------------
section "1b. pattern catalog — agent-side starter pack"
# ---------------------------------------------------------------------------
# Patterns are markdown files on the user's filesystem; the deployed Worker
# serves the official starter pack as a fallback. See src/patterns.ts.

curl -s "$BASE/.well-known/patterns/index.json" -o "$TMP/patterns.json"
jq -e . < "$TMP/patterns.json" > /dev/null \
  && ok "patterns/index.json is valid JSON" \
  || fail "patterns/index.json valid" "parse error"
assert_json "$TMP/patterns.json" '.patterns | length' '5' "manifest lists five starter patterns"

CT_PJ=$(curl -s -o /dev/null -w "%{content_type}" "$BASE/.well-known/patterns/index.json")
assert_contains "$CT_PJ" "application/json" "patterns/index.json served as application/json"

for name in pr-explainer summary-roundup plan-spec-explainer session-explainer review-page; do
  assert_json "$TMP/patterns.json" \
    "[.patterns[] | select(.name==\"$name\")] | length" '1' \
    "manifest includes $name"
  assert_json "$TMP/patterns.json" \
    ".patterns[] | select(.name==\"$name\") | (.url | endswith(\"/.well-known/patterns/$name.md\"))" 'true' \
    "$name URL is well-formed"
  assert_json "$TMP/patterns.json" \
    ".patterns[] | select(.name==\"$name\") | (.triggers | length > 0)" 'true' \
    "$name has triggers"

  curl -s "$BASE/.well-known/patterns/$name.md" -o "$TMP/pattern-$name.md"
  CT_PM=$(curl -s -o /dev/null -w "%{content_type}" "$BASE/.well-known/patterns/$name.md")
  assert_contains "$CT_PM" "text/markdown" "$name.md served as text/markdown"
  head -1 "$TMP/pattern-$name.md" | grep -q '^---$' \
    && ok "$name.md has YAML front matter" \
    || fail "$name.md frontmatter" "missing leading ---"
  grep -q "^name: $name$" "$TMP/pattern-$name.md" \
    && ok "$name.md declares name: $name" \
    || fail "$name.md name" "missing"
done

# Prescriptive patterns ship a reference skeleton beside the .md. The index must
# advertise it, and the structure the pattern mandates must actually be in it —
# an agent that copies a skeleton drifts far less than one authoring from prose.
assert_json "$TMP/patterns.json" \
  '.patterns[] | select(.name=="session-explainer") | (.template_url | endswith("/.well-known/patterns/session-explainer.template.html"))' \
  'true' "session-explainer advertises a template_url"

TPL_URL="$BASE/.well-known/patterns/session-explainer.template.html"
# text/plain on purpose — see getPatternAsset(). A text/html response gets the
# Cloudflare Web Analytics beacon appended at the edge, and an agent filling in
# the skeleton would upload that <script> into the drop body.
CT_TPL=$(curl -s -o /dev/null -w "%{content_type}" "$TPL_URL")
assert_contains "$CT_TPL" "text/plain" "template served as text/plain (blocks HTML rewriting)"
curl -s "$TPL_URL" -o "$TMP/session-template.html"

# Fetch again the way a browser or an HTML-expecting agent would. This is the
# request shape that triggers edge injection, so assert on the *served bytes*
# rather than on the content type — checking the header alone missed this once.
curl -s -H "Accept: text/html" "$TPL_URL" -o "$TMP/session-template-htmlaccept.html"
for variant in "session-template.html" "session-template-htmlaccept.html"; do
  if grep -q "<script" "$TMP/$variant"; then
    fail "template scripts ($variant)" "found <script> — pattern requires zero"
  else
    ok "template has zero script tags ($variant)"
  fi
done
if cmp -s "$TMP/session-template.html" "$TMP/session-template-htmlaccept.html"; then
  ok "template bytes identical regardless of Accept header"
else
  fail "template stability" "Accept: text/html changed the response body"
fi
for landmark in 'class="rail"' 'id="p1"' 'id="p2"' 'id="p3"' 'id="dead-1"' 'id="t1"' 'class="trace"' 'BRAND TOKENS' 'STRUCTURE'; do
  grep -q "$landmark" "$TMP/session-template.html" \
    && ok "template contains $landmark" \
    || fail "template $landmark" "missing"
done

# Adding a tab without adding it to the default-active :not() chain leaves two
# tabs highlighted, because :not(:has(#id)) inherits the id's specificity and
# outranks any later override. Assert the chain covers every non-default tab.
if grep -q 'not(:has(#p2:target)):not(:has(#p3:target)):not(:has(.card:target)) .tabnav a.h' "$TMP/session-template.html"; then
  ok "template default-tab rule excludes every other tab"
else
  fail "template tab specificity" "default a.h rule does not exclude #p3"
fi

# A template filename that belongs to no pattern is still a canonical 404
NF_TPL=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/.well-known/patterns/nope.template.html")
assert_eq "$NF_TPL" "404" "unknown template → 404"

# Unknown pattern → canonical 404 error shape, not an HTML 404
NF_PC=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/.well-known/patterns/does-not-exist.md")
assert_eq "$NF_PC" "404" "unknown pattern → 404"
NF_PB=$(curl -s "$BASE/.well-known/patterns/does-not-exist.md")
assert_contains "$NF_PB" '"code":"not_found"' "unknown pattern uses canonical error shape"

# SKILL.md must teach the convention — agents without local patterns rely on it
curl -s "$BASE/.well-known/agent-skills/htmlbin/SKILL.md" -o "$TMP/skill.md"
grep -q "^## Patterns" "$TMP/skill.md" \
  && ok "SKILL.md documents the patterns convention" \
  || fail "skill patterns section" "missing"
grep -q "\\./\\.htmlbin/patterns/" "$TMP/skill.md" \
  && ok "SKILL.md documents the project-local patterns path" \
  || fail "skill local path" "missing"
grep -q "~/.config/htmlbin/patterns/" "$TMP/skill.md" \
  && ok "SKILL.md documents the machine-global patterns path" \
  || fail "skill global path" "missing"

# Every catalog pattern must be named in SKILL.md. The skill teaches the
# convention, but an agent that skims it without fetching index.json still
# needs to know what's on offer — a new pattern that lands in the catalog
# and never reaches the skill is invisible to those agents.
for name in $(jq -r '.patterns[].name' < "$TMP/patterns.json"); do
  grep -q "\`$name\`" "$TMP/skill.md" \
    && ok "SKILL.md names $name" \
    || fail "skill names $name" "not in SKILL.md"
done
grep -q "^## Quality floor" "$TMP/skill.md" \
  && ok "SKILL.md documents the quality floor" \
  || fail "skill quality floor" "missing"
grep -q "^## Make it feel like" "$TMP/skill.md" \
  && ok "SKILL.md documents brand sensing" \
  || fail "skill brand sensing" "missing"
grep -q -- '--rawfile html page.html' "$TMP/skill.md" && ! grep -q '"html": "<!doctype' "$TMP/skill.md" \
  && ok "SKILL.md uploads HTML from a file, never inline" \
  || fail "skill file recipe" "missing, or an inline HTML example is back"
publish_sections() { sed -n '/^## Common operations/,/^### Update title/p' "$1"; }
[ "$(publish_sections "$TMP/skill.md")" = "$(publish_sections "$(dirname "$0")/../skills/htmlbin/SKILL.md")" ] \
  && ok "served publish recipes match skills/htmlbin/SKILL.md" \
  || fail "skill mirror" "src/skill.ts and skills/htmlbin/SKILL.md recipes differ"

# Edge cache policy: opt-in only, and negotiated URLs must vary.
header() { curl -sI "$BASE$1" | tr -d '\r' | grep -i "^$2:" | head -1; }
assert_contains "$(header / cache-control)" "s-maxage" "GET / is edge-cacheable"
assert_contains "$(header / vary)" "Accept" "GET / varies on Accept"
assert_contains "$(header /verify cache-control)" "no-store" "/verify is never cached"
assert_contains "$(header '/api/auth/poll?token=x' cache-control)" "no-store" "/api/auth/poll is never cached"
assert_contains "$(header /api/me cache-control)" "no-store" "/api/me is never cached"
assert_contains "$(header /p/nothere1 cache-control)" "no-store" "404s are never cached"

# ---------------------------------------------------------------------------
section "2. agent onboarding"
# ---------------------------------------------------------------------------
# Default: JSON descriptor (data, not prose). Markdown is opt-in via
# Accept: text/markdown or ?format=md.
CT=$(curl -s -o /dev/null -w "%{content_type}" "$BASE/api/onboard")
assert_contains "$CT" "application/json" "/api/onboard defaults to application/json"

curl -s "$BASE/api/onboard" -o "$TMP/onboard.json"
jq -e '.auth.steps | length >= 3' < "$TMP/onboard.json" > /dev/null \
  && ok "/api/onboard JSON descriptor lists auth steps" \
  || fail "/api/onboard JSON descriptor" "auth.steps missing or empty"
assert_json "$TMP/onboard.json" '.publish.method' 'POST' "onboard descriptor names publish method"
assert_json "$TMP/onboard.json" '.auth.token_storage.primary' './.htmlbin/token' "onboard recommends project-local token path"

ONBOARD_MD=$(curl -s -H "Accept: text/markdown" "$BASE/api/onboard")
CT_MD=$(curl -s -o /dev/null -w "%{content_type}" -H "Accept: text/markdown" "$BASE/api/onboard")
assert_contains "$CT_MD" "text/markdown" "/api/onboard with Accept: text/markdown returns markdown"
assert_contains "$ONBOARD_MD" "POST /api/auth/start" "markdown variant documents auth start"
assert_contains "$ONBOARD_MD" "POST /api/drops" "markdown variant documents drop creation"

# ---------------------------------------------------------------------------
section "3. auth — device-code flow"
# ---------------------------------------------------------------------------
curl -s -X POST "$BASE/api/auth/start" \
  -H "Content-Type: application/json" \
  -d '{"label":"agent-e2e"}' -o "$TMP/start.json"

VCODE=$(jq -r .code < "$TMP/start.json")
POLL=$(jq -r .poll_token < "$TMP/start.json")
EXPIRES=$(jq -r .expires_in < "$TMP/start.json")
[ -n "$VCODE" ] && [ "$VCODE" != "null" ] && ok "auth/start returns a code" || fail "auth/start code" "$VCODE"
[ -n "$POLL" ]  && ok "auth/start returns a poll_token" || fail "poll_token" "empty"
assert_eq "$EXPIRES" "600" "auth/start expires_in == 600"
info "code=$VCODE  poll=${POLL:0:12}…"

PEND=$(curl -s "$BASE/api/auth/poll?token=$POLL")
assert_contains "$PEND" '"pending"' "poll before verify returns pending"

NF=$(curl -s "$BASE/api/auth/poll?token=does-not-exist")
assert_contains "$NF" '"not_found"' "poll with bad token returns not_found"

# Human signs in with GitHub (dev-mock short-circuits github.com so the
# script doesn't need a browser or a real OAuth app — see
# src/github-oauth.ts). Each run picks a unique mock login so successive
# test runs against the same local D1 don't collide on github_user_id.
GH_LOGIN_1="e2e-$RANDOM-$RANDOM"
VRESP=$(curl -sL -o "$TMP/approve.html" -w "%{http_code}" \
  "$BASE/auth/github/start?code=$VCODE&mock_login=$GH_LOGIN_1")
assert_eq "$VRESP" "200" "GET /auth/github/start returns 200 after callback"
grep -q "Approve agent" "$TMP/approve.html" \
  && ok "sign-in lands on the approve screen" || fail "approve screen" "no approve button"
grep -q "$VCODE" "$TMP/approve.html" \
  && ok "approve screen shows the code" || fail "approve code" "missing $VCODE"

# Signing in alone must not hand over a token
UNAPPROVED=$(curl -s "$BASE/api/auth/poll?token=$POLL")
assert_eq "$(echo "$UNAPPROVED" | jq -r .status)" "pending" "poll after sign-in, before approval → pending"
assert_eq "$(echo "$UNAPPROVED" | jq -r '.api_token // "none"')" "none" "no token before approval"

FORGED=$(submit_approval "$TMP/approve.html" approve "$TMP/forged.html" "someone-else")
assert_eq "$FORGED" "400" "approval with a changed identity → 400"

ARESP=$(submit_approval "$TMP/approve.html" approve "$TMP/verify.html")
assert_eq "$ARESP" "200" "POST /auth/github/approve returns 200"
AGAIN=$(submit_approval "$TMP/approve.html" approve "$TMP/again.html")
assert_eq "$AGAIN" "409" "approving the same code twice → 409"
grep -q -i "done\|verified\|complete" "$TMP/verify.html" \
  && ok "verify page shows success" || fail "verify success" "no confirmation text"
grep -q "$GH_LOGIN_1" "$TMP/verify.html" \
  && ok "verify page shows the github login" || fail "github login on success" "missing $GH_LOGIN_1"

# Poll AFTER → verified, returns api_token (one-time read)
curl -s "$BASE/api/auth/poll?token=$POLL" -o "$TMP/verified.json"
TOKEN=$(jq -r .api_token < "$TMP/verified.json")
[ -n "$TOKEN" ] && [ "$TOKEN" != "null" ] && ok "poll after verify returns api_token" || fail "api_token" "$TOKEN"
[[ "$TOKEN" == hb_* ]] && ok "token has hb_ prefix" || fail "token prefix" "got=${TOKEN:0:6}"
info "token=${TOKEN:0:14}…"

SECOND=$(curl -s "$BASE/api/auth/poll?token=$POLL")
assert_contains "$SECOND" '"claimed"' "second poll returns claimed (one-time read enforced)"

# Declining ends the flow without a token
curl -s -X POST "$BASE/api/auth/start" -o "$TMP/start-no.json"
CNO=$(jq -r .code < "$TMP/start-no.json")
curl -sL -o "$TMP/approve-no.html" "$BASE/auth/github/start?code=$CNO&mock_login=$GH_LOGIN_1"
DRESP=$(submit_approval "$TMP/approve-no.html" decline "$TMP/declined.html")
assert_eq "$DRESP" "200" "declining returns 200"
DPOLL=$(curl -s "$BASE/api/auth/poll?token=$(jq -r .poll_token < "$TMP/start-no.json")")
assert_eq "$(echo "$DPOLL" | jq -r .status)" "expired" "poll after decline → expired"
LATE=$(submit_approval "$TMP/approve-no.html" approve "$TMP/late.html")
assert_eq "$LATE" "409" "approving after a decline → 409"

B401=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/api/drops" -H "Authorization: Bearer hb_nope")
assert_eq "$B401" "401" "bad token → 401"

N401=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/api/drops")
assert_eq "$N401" "401" "no auth → 401"

# Every authed route, exact paths included, must reject a missing and a bad token.
while read -r M P; do
  ARGS=(-X "$M"); [ "$M" = HEAD ] && ARGS=(-I)
  NOTOK=$(curl -s -o /dev/null -w "%{http_code}" "${ARGS[@]}" "$BASE$P")
  BADTOK=$(curl -s -o /dev/null -w "%{http_code}" "${ARGS[@]}" "$BASE$P" -H "Authorization: Bearer hb_nope")
  assert_eq "$NOTOK $BADTOK" "401 401" "$M $P without / with a bad token → 401"
done <<'ROUTES'
GET /api/me
HEAD /api/me
GET /api/tokens
HEAD /api/tokens
DELETE /api/tokens/0123456789ab
GET /api/drops
HEAD /api/drops
POST /api/drops
GET /api/drops/aB3xK7gPq
HEAD /api/drops/aB3xK7gPq
PUT /api/drops/aB3xK7gPq
PATCH /api/drops/aB3xK7gPq
DELETE /api/drops/aB3xK7gPq
POST /api/drops/aB3xK7gPq/passcode
GET /api/drops/aB3xK7gPq/versions
HEAD /api/drops/aB3xK7gPq/versions
GET /api/drops/aB3xK7gPq/v/1
HEAD /api/drops/aB3xK7gPq/v/1
DELETE /api/drops/aB3xK7gPq/v/1
ROUTES

ME=$(curl -s "$BASE/api/me" -H "Authorization: Bearer $TOKEN")
assert_contains "$ME" '"user_id"' "/api/me returns user_id with valid token"

# ---------------------------------------------------------------------------
section "4. drops — create / read / update / list"
# ---------------------------------------------------------------------------
cat > "$TMP/drop.html" <<'HTML'
<!doctype html>
<html><body style="font-family:system-ui;padding:48px">
<h1>e2e drop</h1><p>created by agent</p>
</body></html>
HTML

jq -n --arg t "e2e: agent test" \
       --arg d "created by automated test" \
       --rawfile h "$TMP/drop.html" \
       '{title:$t, description:$d, html:$h}' \
| curl -s -X POST "$BASE/api/drops" \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    -d @- -o "$TMP/created.json"

SLUG=$(jq -r .slug < "$TMP/created.json")
URL=$(jq -r .url < "$TMP/created.json")
[ -n "$SLUG" ] && [ "$SLUG" != "null" ] && ok "POST /api/drops returns slug" || fail "create slug" "$SLUG"
[ -n "$URL" ]  && [ "$URL" != "null" ]  && ok "POST /api/drops returns url"  || fail "create url" "$URL"
info "slug=$SLUG"
info "url=$URL"

VC=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/p/$SLUG")
assert_eq "$VC" "200" "GET /p/$SLUG returns 200 (public viewer)"

RAW=$(curl -s "$BASE/p/$SLUG/raw")
assert_contains "$RAW" "e2e drop" "GET /p/$SLUG/raw serves the HTML body"
assert_contains "$RAW" "data-htmlbin-safety" "raw HTML carries the mobile safety-net stylesheet"
assert_contains "$RAW" "name=\"viewport\"" "raw HTML gets a viewport meta injected when missing"
RC=$(curl -s -o /dev/null -w "%{content_type}" "$BASE/p/$SLUG/raw")
assert_contains "$RC" "text/html" "raw is served as text/html"
RAW_CSP=$(curl -sI "$BASE/p/$SLUG/raw" | tr -d '\r' | grep -i '^content-security-policy:')
assert_contains "$RAW_CSP" "sandbox allow-scripts" "raw is sandboxed when opened directly"
if echo "$RAW_CSP" | grep -q "allow-same-origin"; then
  fail "raw sandbox" "allow-same-origin must never be set"
else
  ok "raw sandbox keeps pages off htmlbin's own origin"
fi

INLINE_CSS=$(curl -s "$BASE/verify" | tr '\n' ' ' | sed 's/.*<style> *@font-face/@font-face/; s/<\/style>.*//')
assert_contains "$INLINE_CSS" 'content: "— "' "inlined CSS keeps strings as written"
assert_eq "$(printf '%s' "$INLINE_CSS" | grep -c '/\*')" "0" "inlined CSS carries no comments"

curl -s "$BASE/api/drops/$SLUG" -H "Authorization: Bearer $TOKEN" -o "$TMP/meta.json"
assert_json "$TMP/meta.json" '.slug' "$SLUG" "GET /api/drops/:slug returns own metadata"
assert_json "$TMP/meta.json" '.locked' 'false' "fresh drop is not locked"

curl -s "$BASE/api/drops" -H "Authorization: Bearer $TOKEN" -o "$TMP/list.json"
assert_json "$TMP/list.json" "[.data[] | select(.slug==\"$SLUG\")] | length" '1' "GET /api/drops lists my drop"
assert_json "$TMP/list.json" '.pagination.page' '1' "GET /api/drops returns pagination block"

# Update
jq -n '{html:"<h1>updated by agent</h1>",context:"e2e <context>"}' \
| curl -s -X PUT "$BASE/api/drops/$SLUG" \
    -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    -d @- -o "$TMP/updated.json"
assert_json "$TMP/updated.json" '.slug' "$SLUG" "PUT /api/drops/:slug returns slug"
RAW2=$(curl -s "$BASE/p/$SLUG/raw")
assert_contains "$RAW2" "updated by agent" "raw HTML reflects update"
ORDER=$(curl -s "$BASE/p/$SLUG" | grep -o '<iframe class="canvas"\|id="ctxPanel"\|e2e &lt;context&gt;' | tr '\n' ' ')
assert_eq "$ORDER" '<iframe class="canvas" id="ctxPanel" e2e &lt;context&gt; ' "viewer sends the drop's iframe before the context text"

# ---------------------------------------------------------------------------
section "4a. from-file recipes — run exactly what the descriptor advertises"
# ---------------------------------------------------------------------------
mkdir -p "$TMP/agent/.htmlbin" && printf "%s" "$TOKEN" > "$TMP/agent/.htmlbin/token"
printf '<!doctype html>\n<html><head><meta name="viewport" content="width=device-width"></head><body>\r\n<p title="q">it'"'"'s \\n $HOME `x` — 日本語 🎉</p>\n</body></html>\n' \
  > "$TMP/agent/page.html"

# $1 = command. Runs it in the agent's directory, against $BASE.
run_recipe() {
  local cmd="${1//$(jq -r .public_url < "$TMP/onboard.json")/$BASE}"
  (cd "$TMP/agent" && bash -c "${cmd//<slug>/${SLUG_F:-}}")
}
# The served page minus the injected safety net must equal the local file.
assert_page_matches() {
  curl -s "$BASE/p/$SLUG_F/raw" -o "$TMP/f-raw.html"
  python3 - "$TMP/f-raw.html" "$TMP/agent/page.html" <<'PY' && ok "$1" || fail "$1" "stored HTML differs from page.html"
import re, sys
raw, page = (open(p, "rb").read() for p in sys.argv[1:])
sys.exit(re.sub(rb"<style data-htmlbin-safety>.*?</style>", b"", raw, flags=re.S) != page)
PY
}

run_recipe "$(jq -r .publish.from_file.command < "$TMP/onboard.json")" > "$TMP/f-created.json"
SLUG_F=$(jq -r .slug < "$TMP/f-created.json")
assert_json "$TMP/f-created.json" '.latest_version' '1' "publish.from_file.command creates a drop"
assert_page_matches "published page matches the file byte for byte"

sed 's/it.s/it is/' "$TMP/agent/page.html" > "$TMP/f-edit" && mv "$TMP/f-edit" "$TMP/agent/page.html"
run_recipe "$(jq -r .iterate.new_version.from_file.command < "$TMP/onboard.json")" > "$TMP/f-updated.json"
assert_json "$TMP/f-updated.json" '.latest_version' '2' "iterate.new_version.from_file.command mints v2"
assert_page_matches "edited page matches the file byte for byte"

run_recipe "$(jq -r .publish.from_file.body_without_jq < "$TMP/onboard.json")" > "$TMP/f-body.json"
jq -j .html < "$TMP/f-body.json" | cmp -s - "$TMP/agent/page.html" \
  && ok "body_without_jq builds the same HTML" || fail "body_without_jq" "HTML differs"
curl -s -o /dev/null -X DELETE "$BASE/api/drops/$SLUG_F" -H "Authorization: Bearer $TOKEN"

# ---------------------------------------------------------------------------
section "4b. metadata — owner-side tag bag + lookup-then-mutate"
# ---------------------------------------------------------------------------
# Default-empty serialization on the drop we created above (no metadata sent).
assert_json "$TMP/meta.json" '.metadata' '{}' "drop without metadata serializes as {}"

# Use a per-run repo tag so parallel CI doesn't collide on the same account.
REPO_TAG="e2e/$RANDOM-$RANDOM"

# Scenario 1: POST with metadata round-trips on response and on GET
jq -n --rawfile h "$TMP/drop.html" --arg repo "$REPO_TAG" '{
  title:"e2e: with metadata",
  html:$h,
  metadata:{repo:$repo, pr:"42", agent:"e2e"}
}' | curl -s -X POST "$BASE/api/drops" \
       -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
       -d @- -o "$TMP/m-created.json"
SLUG_M=$(jq -r .slug < "$TMP/m-created.json")
[ -n "$SLUG_M" ] && [ "$SLUG_M" != "null" ] \
  && ok "POST with metadata returns slug" || fail "metadata create slug" "$SLUG_M"
assert_json "$TMP/m-created.json" '.metadata.repo' "$REPO_TAG" "POST round-trips metadata.repo"
assert_json "$TMP/m-created.json" '.metadata.pr'   '42'         "POST round-trips metadata.pr"

curl -s "$BASE/api/drops/$SLUG_M" -H "Authorization: Bearer $TOKEN" -o "$TMP/m-read.json"
assert_json "$TMP/m-read.json" '.metadata.agent' 'e2e' "GET reads back metadata.agent"

# Scenario 2: PATCH replaces the whole metadata map (old keys removed)
jq -n '{metadata:{repo:"replaced", pr:"99"}}' \
| curl -s -X PATCH "$BASE/api/drops/$SLUG_M" \
    -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    -d @- -o "$TMP/m-patched.json"
assert_json "$TMP/m-patched.json" '.metadata.repo' 'replaced' "PATCH overwrites metadata.repo"
assert_json "$TMP/m-patched.json" '.metadata | has("agent")' 'false' "PATCH removed un-resent metadata.agent (replace-whole)"

# PATCH without `metadata` field leaves it untouched
jq -n '{title:"e2e: title-only patch"}' \
| curl -s -X PATCH "$BASE/api/drops/$SLUG_M" \
    -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    -d @- -o "$TMP/m-title.json"
assert_json "$TMP/m-title.json" '.metadata.repo' 'replaced' "PATCH without metadata field leaves metadata untouched"

# Restore the original tag so the filter test below has a known target
jq -n --arg repo "$REPO_TAG" '{metadata:{repo:$repo, pr:"42"}}' \
| curl -s -X PATCH "$BASE/api/drops/$SLUG_M" \
    -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    -d @- > /dev/null

# Scenario 3: PUT mints a new version AND updates metadata as a side effect
jq -n '{html:"<h1>v2 with retag</h1>", metadata:{repo:"retagged", pr:"42"}}' \
| curl -s -X PUT "$BASE/api/drops/$SLUG_M" \
    -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    -d @- -o "$TMP/m-put.json"
assert_json "$TMP/m-put.json" '.latest_version' '2' "PUT mints v2"
assert_json "$TMP/m-put.json" '.metadata.repo' 'retagged' "PUT updates metadata as side effect"

# Restore the original tag again before filtering
jq -n --arg repo "$REPO_TAG" '{metadata:{repo:$repo, pr:"42"}}' \
| curl -s -X PATCH "$BASE/api/drops/$SLUG_M" \
    -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    -d @- > /dev/null

# Scenario 4: GET filter — AND across keys, miss on partial match
REPO_ENC=$(printf '%s' "$REPO_TAG" | jq -sRr @uri)
curl -s "$BASE/api/drops?metadata.repo=$REPO_ENC&metadata.pr=42" \
  -H "Authorization: Bearer $TOKEN" -o "$TMP/m-filter.json"
assert_json "$TMP/m-filter.json" '.data | length' '1' "filter on {repo, pr} matches exactly the one drop"
assert_json "$TMP/m-filter.json" '.data[0].slug' "$SLUG_M" "filter returns the right slug"

curl -s "$BASE/api/drops?metadata.repo=$REPO_ENC&metadata.pr=999" \
  -H "Authorization: Bearer $TOKEN" -o "$TMP/m-miss.json"
assert_json "$TMP/m-miss.json" '.data | length' '0' "filter with one wrong pair returns no matches (AND)"

# Scenario 5: size violations rejected with invalid_arg
TOO_MANY=$(jq -nc '{title:"x", html:"<p>x</p>", metadata: ([range(11)] | map({(tostring): "v"}) | add)}')
ERR_KEYS=$(curl -s -X POST "$BASE/api/drops" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "$TOO_MANY")
assert_contains "$ERR_KEYS" "invalid_arg" "metadata with >10 keys → invalid_arg"
assert_contains "$ERR_KEYS" "max_keys"    "error details name max_keys"

LONG_VAL=$(python3 -c 'print("v"*300)' 2>/dev/null || printf 'v%.0s' {1..300})
ERR_VAL=$(jq -n --arg v "$LONG_VAL" '{title:"x", html:"<p>x</p>", metadata:{repo:$v}}' \
  | curl -s -X POST "$BASE/api/drops" \
      -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d @-)
assert_contains "$ERR_VAL" "invalid_arg" "metadata value > 256 chars → invalid_arg"

# Scenario 6: bad key shapes rejected with invalid_arg
ERR_BADKEY=$(curl -s -X POST "$BASE/api/drops" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"x","html":"<p>x</p>","metadata":{".leading-dot":"v"}}')
assert_contains "$ERR_BADKEY" "invalid_arg" "metadata key starting with '.' → invalid_arg"

ERR_BADTYPE=$(curl -s -X POST "$BASE/api/drops" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"x","html":"<p>x</p>","metadata":{"pr":42}}')
assert_contains "$ERR_BADTYPE" "invalid_arg" "non-string metadata value → invalid_arg"

ERR_FILT=$(curl -s "$BASE/api/drops?metadata..leading=v" \
  -H "Authorization: Bearer $TOKEN")
assert_contains "$ERR_FILT" "invalid_arg" "bad filter key on GET → invalid_arg"

# Tidy up the metadata test drop so the account count stays clean
curl -s -X DELETE "$BASE/api/drops/$SLUG_M" -H "Authorization: Bearer $TOKEN" > /dev/null

# Public drops get a short, tagged edge TTL; locked ones are checked below.
assert_contains "$(header "/p/$SLUG" cloudflare-cdn-cache-control)" "max-age=60" "public viewer has a 60s edge TTL"
assert_contains "$(header "/p/$SLUG/raw" cache-tag)" "drop-$SLUG" "raw HTML carries the drop's cache tag"

# ---------------------------------------------------------------------------
section "5. passcode lifecycle"
# ---------------------------------------------------------------------------
curl -s -X POST "$BASE/api/drops/$SLUG/passcode" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"passcode":"e2e-secret"}' -o "$TMP/lock.json"
assert_json "$TMP/lock.json" '.locked' 'true' "POST /passcode locks the drop"

LC=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/p/$SLUG/raw")
assert_eq "$LC" "302" "locked /raw returns 302"

GATE=$(curl -s "$BASE/p/$SLUG")
assert_contains "$GATE" "locked" "viewer shows passcode gate when locked"
assert_contains "$GATE" "soft gate" "gate explains the lock"

assert_contains "$(header "/p/$SLUG" cloudflare-cdn-cache-control)" "no-store" "locked gate is not edge-cached"
assert_contains "$(header "/p/$SLUG/raw" cloudflare-cdn-cache-control)" "no-store" "locked raw redirect is not edge-cached"

WRONG=$(curl -s -X POST "$BASE/p/$SLUG/unlock" \
  -H "Content-Type: application/x-www-form-urlencoded" --data-urlencode "passcode=nope")
assert_contains "$WRONG" "incorrect" "wrong passcode is rejected"

RIGHT_HEAD=$(curl -s -i -c "$TMP/cookies" -X POST "$BASE/p/$SLUG/unlock" \
  -H "Content-Type: application/x-www-form-urlencoded" --data-urlencode "passcode=e2e-secret")
RIGHT_CODE=$(echo "$RIGHT_HEAD" | head -1 | awk '{print $2}')
assert_eq "$RIGHT_CODE" "302" "correct passcode returns 302"
grep -q "wu_$SLUG" "$TMP/cookies" && ok "unlock sets wu_$SLUG cookie" || fail "unlock cookie" "missing"

WRAW=$(curl -s -b "$TMP/cookies" "$BASE/p/$SLUG/raw")
assert_contains "$WRAW" "updated by agent" "with cookie, raw HTML loads"

NOCOOKIE=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/p/$SLUG/raw")
assert_eq "$NOCOOKIE" "302" "without cookie, still locked"

curl -s -X POST "$BASE/api/drops/$SLUG/passcode" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"passcode":""}' -o "$TMP/unlock.json"
assert_json "$TMP/unlock.json" '.locked' 'false' "POST /passcode with empty unlocks"
PUB=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/p/$SLUG/raw")
assert_eq "$PUB" "200" "after unlock, /raw is 200 again"

SHORT=$(curl -s -X POST "$BASE/api/drops/$SLUG/passcode" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"passcode":"ab"}')
assert_contains "$SHORT" "passcode_too_short" "passcode < 4 chars rejected"

# Attempts are capped at 10/min per drop + IP. 22 tries exceed the cap even if
# the loop straddles a minute boundary.
curl -s -o /dev/null -X POST "$BASE/api/drops/$SLUG/passcode" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"passcode":"hunter2"}'
LIMITED=""
for _ in $(seq 1 22); do
  LIMITED=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/p/$SLUG/unlock" -d "passcode=wrong")
  [ "$LIMITED" = "429" ] && break
done
assert_eq "$LIMITED" "429" "repeated wrong passcodes → 429"
curl -s -o /dev/null -X POST "$BASE/api/drops/$SLUG/passcode" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"passcode":""}'

# ---------------------------------------------------------------------------
section "6. ownership + validation (second user)"
# ---------------------------------------------------------------------------
curl -s -X POST "$BASE/api/auth/start" -H "Content-Type: application/json" \
  -d '{"label":"agent-2"}' -o "$TMP/start2.json"
C2=$(jq -r .code < "$TMP/start2.json")
P2=$(jq -r .poll_token < "$TMP/start2.json")
GH_LOGIN_2="e2e2-$RANDOM-$RANDOM"
curl -sL -o "$TMP/approve2.html" "$BASE/auth/github/start?code=$C2&mock_login=$GH_LOGIN_2"
submit_approval "$TMP/approve2.html" approve /dev/null > /dev/null
curl -s "$BASE/api/auth/poll?token=$P2" -o "$TMP/verified2.json"
TOKEN2=$(jq -r .api_token < "$TMP/verified2.json")
[[ "$TOKEN2" == hb_* ]] && ok "second agent gets its own token" || fail "second token" "$TOKEN2"

# Other user can't read my drop's metadata
OTHER=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/api/drops/$SLUG" -H "Authorization: Bearer $TOKEN2")
assert_eq "$OTHER" "403" "other user → 403 on GET metadata"

OUPD=$(curl -s -o /dev/null -w "%{http_code}" -X PUT "$BASE/api/drops/$SLUG" \
  -H "Authorization: Bearer $TOKEN2" -H "Content-Type: application/json" \
  -d '{"html":"<h1>pwned</h1>"}')
assert_eq "$OUPD" "403" "other user → 403 on PUT"

ODEL=$(curl -s -o /dev/null -w "%{http_code}" -X DELETE "$BASE/api/drops/$SLUG" \
  -H "Authorization: Bearer $TOKEN2")
assert_eq "$ODEL" "403" "other user → 403 on DELETE"

ANYONE=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/p/$SLUG")
assert_eq "$ANYONE" "200" "public view works for anyone (drop is unlocked)"

# Validation
EBAD=$(curl -s -X POST "$BASE/api/drops" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"","html":"<h1>x</h1>"}')
assert_contains "$EBAD" "title_required" "empty title rejected"

MBAD=$(curl -s -X POST "$BASE/api/drops" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"x"}')
assert_contains "$MBAD" "html_required" "missing html rejected"

ISL=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/p/!!")
assert_eq "$ISL" "404" "invalid slug → 404"

NS=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/p/totally-fake-slug-12345")
assert_eq "$NS" "404" "nonexistent slug → 404"

# Second user's list is empty
curl -s "$BASE/api/drops" -H "Authorization: Bearer $TOKEN2" -o "$TMP/list2.json"
assert_json "$TMP/list2.json" '.data | length' '0' "second agent's list is empty"

# ---------------------------------------------------------------------------
section "6b. simultaneous updates + next-request privacy"
# ---------------------------------------------------------------------------
curl -s -X POST "$BASE/api/drops" -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"title":"race","html":"<p>one</p>"}' -o "$TMP/race.json"
SLUG_R=$(jq -r .slug < "$TMP/race.json")
for X in AAA BBB; do
  curl -s -o /dev/null -w "%{http_code}\n" -X PUT "$BASE/api/drops/$SLUG_R" \
    -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    -d "{\"html\":\"<p>$X</p>\",\"context\":\"$X\"}" > "$TMP/race-$X" &
done
wait
assert_eq "$(sort -u "$TMP/race-AAA" "$TMP/race-BBB")" "200" "two simultaneous PUTs both succeed"
for N in 2 3; do
  CTX=$(curl -s "$BASE/api/drops/$SLUG_R/v/$N" -H "Authorization: Bearer $TOKEN" | jq -r .context)
  assert_contains "$(curl -s "$BASE/p/$SLUG_R/raw?v=$N")" "<p>$CTX</p>" "v$N serves its own HTML"
done
NEXT=$(curl -s -X PUT "$BASE/api/drops/$SLUG_R" -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -d '{"html":"<p>four</p>"}' | jq -r .latest_version)
assert_eq "$NEXT" "4" "the next update continues the numbering"
assert_contains "$(curl -s "$BASE/p/$SLUG_R/raw")" "<p>four</p>" "/raw serves an update on the next request"

curl -s -o /dev/null -X POST "$BASE/api/drops/$SLUG_R/passcode" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"passcode":"abcd"}'
LOCKED_RAW=$(curl -s -w "%{http_code}" "$BASE/p/$SLUG_R/raw")
assert_eq "$LOCKED_RAW" "302" "locking stops /raw on the next request, with no body"
if curl -s "$BASE/p/$SLUG_R" | grep -q "<iframe"; then
  fail "locking shows the gate on the next request" "viewer still served"
else ok "locking shows the gate on the next request"; fi
curl -s -o /dev/null -X POST "$BASE/api/drops/$SLUG_R/passcode" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"passcode":""}'
curl -s -o /dev/null "$BASE/p/$SLUG_R/raw"
curl -s -o /dev/null -X DELETE "$BASE/api/drops/$SLUG_R" -H "Authorization: Bearer $TOKEN"
assert_eq "$(curl -s -o /dev/null -w "%{http_code}" "$BASE/p/$SLUG_R/raw?v=2")" "404" "deleting stops /raw on the next request"

# ---------------------------------------------------------------------------
section "6c. live pages — answers"
# ---------------------------------------------------------------------------
AUTH=(-H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json")
AUTH2=(-H "Authorization: Bearer $TOKEN2" -H "Content-Type: application/json")
VIEWER=(-H "X-Htmlbin-Viewer: 1" -H "Content-Type: application/json")
status() { curl -s -o "$TMP/out.json" -w "%{http_code}" "$@"; }
code() { jq -r '.error.code // "none"' < "$TMP/out.json"; }

curl -s "$BASE/page.js" | grep -q "htmlbin.respond" && ok "/page.js serves the helper" || fail "/page.js" "missing"

S=$(status -X POST "$BASE/p/$SLUG/responses" "${VIEWER[@]}" -d '{"data":{"a":"b"}}')
assert_eq "$S $(code)" "403 responses_disabled" "answers are off by default"
S=$(status -X PATCH "$BASE/api/drops/$SLUG" "${AUTH[@]}" -d '{"responses_enabled":"yes"}')
assert_eq "$S" "400" "responses_enabled must be a boolean"
curl -s -X PATCH "$BASE/api/drops/$SLUG" "${AUTH[@]}" -d '{"responses_enabled":true}' -o "$TMP/live.json"
assert_json "$TMP/live.json" '.responses_enabled' 'true' "PATCH turns answers on"
assert_contains "$(curl -s "$BASE/p/$SLUG?v=1")" "answers you send on this page" "viewer says where answers go"

S=$(status -X POST "$BASE/p/$SLUG/responses" "${VIEWER[@]}" -d '{"version":1,"data":{"verdict":"approve","score":4}}')
assert_eq "$S" "201" "a visitor can answer without an account"
S=$(status -X POST "$BASE/p/$SLUG/responses" -H "Content-Type: application/json" -d '{"data":{"a":"b"}}')
assert_eq "$S" "403" "an answer from outside the viewer is refused"
S=$(status -X POST "$BASE/p/$SLUG/responses" "${VIEWER[@]}" -d '{"data":{"a":{"nested":1}}}')
assert_eq "$S $(code)" "400 invalid_arg" "nested values are refused"
head -c 20000 /dev/zero | tr '\0' 'x' | jq -Rs '{data:{a:.}}' > "$TMP/big.json"
S=$(status -X POST "$BASE/p/$SLUG/responses" "${VIEWER[@]}" -d @"$TMP/big.json")
assert_eq "$S $(code)" "400 invalid_arg" "an oversized answer is refused"

status "$BASE/api/drops/$SLUG/responses" "${AUTH[@]}" > /dev/null
assert_json "$TMP/out.json" '.data | length' '1' "owner reads the answer"
assert_json "$TMP/out.json" '.data[0] | "\(.version) \(.data.verdict) \(.data.score)"' '1 approve 4' "answer keeps its version and values"
assert_json "$TMP/out.json" '.notice | contains("untrusted")' 'true' "answers are labelled untrusted"
LAST=$(jq -r '.data[0].created_at' < "$TMP/out.json"); RID=$(jq -r '.data[0].id' < "$TMP/out.json")
status "$BASE/api/drops/$SLUG/responses?since=$LAST" "${AUTH[@]}" > /dev/null
assert_json "$TMP/out.json" '.data | length' '0' "since returns only newer answers"
S=$(status "$BASE/api/drops/$SLUG/responses" "${AUTH2[@]}"); assert_eq "$S" "403" "other user can't read answers"
S=$(status "$BASE/api/drops/$SLUG/responses"); assert_eq "$S" "401" "no auth can't read answers"
S=$(status -X DELETE "$BASE/api/drops/$SLUG/responses/$RID" "${AUTH2[@]}"); assert_eq "$S" "403" "other user can't delete an answer"
S=$(status -X DELETE "$BASE/api/drops/$SLUG/responses/$RID" "${AUTH[@]}"); assert_eq "$S" "204" "owner deletes an answer"

LAST_S=""
for _ in $(seq 31); do LAST_S=$(status -X POST "$BASE/p/$SLUG/responses" "${VIEWER[@]}" -d '{"data":{"a":"b"}}'); done
assert_eq "$LAST_S $(code)" "429 rate_limited" "one visitor can't flood a page"

# ---------------------------------------------------------------------------
section "6d. live pages — outside data and keys"
# ---------------------------------------------------------------------------
# api.mock.test is answered in-process under the dev-mock sentinel.
SRC="$BASE/api/drops/$SLUG/sources"
put_source() { status -X PUT "$SRC/$1" "${AUTH[@]}" -d "$2"; }

for u in http://api.mock.test/items https://127.0.0.1/ https://2130706433/ 'https://[::1]/' https://localhost/ \
         https://db.internal/ https://user:pw@api.mock.test/ https://api.mock.test:8443/ https://x.workers.dev/; do
  S=$(put_source bad "{\"mode\":\"feed\",\"url\":\"$u\"}")
  assert_eq "$S" "400" "source URL refused: $u"
done
S=$(put_source bad '{"mode":"feed","url":"https://api.mock.test/items?api_key=abc"}'); assert_eq "$S" "400" "a key in the URL is refused"
S=$(put_source bad '{"mode":"feed","url":"https://api.mock.test/items","interval_minutes":5}'); assert_eq "$S" "400" "feed interval has a floor"
S=$(put_source bad '{"mode":"live","url":"https://api.mock.test/items","method":"POST"}'); assert_eq "$S" "400" "sources are GET only"

S=$(put_source news '{"mode":"feed","url":"https://api.mock.test/items","fields":["items[].title"]}')
assert_eq "$S" "200" "a feed can be added"
assert_json "$TMP/out.json" '.data | tojson' '{"items":[{"title":"First"},{"title":"Second"}]}' "feed is fetched at once and keeps only listed fields"
S=$(status "$BASE/p/$SLUG/data/news" "${VIEWER[@]}")
assert_eq "$S $(jq -r '.data.items[1].title' < "$TMP/out.json")" "200 Second" "a visitor reads the stored copy"
S=$(status "$BASE/p/$SLUG/data/news"); assert_eq "$S" "403" "data requests from outside the viewer are refused"
S=$(status "$BASE/p/$SLUG/data/nope" "${VIEWER[@]}"); assert_eq "$S" "404" "unknown source → 404"
for bad in redirect large text missing; do
  put_source broken "{\"mode\":\"feed\",\"url\":\"https://api.mock.test/$bad\"}" > /dev/null
  assert_json "$TMP/out.json" '(.data == null) and (.last_error | length > 0) and (.last_error | contains("http") | not)' 'true' "feed failure is reported: $bad"
done

S=$(status -X PUT "$BASE/api/secrets/MOCK_KEY" "${AUTH[@]}" -d '{"value":"mock-key-123","host":"api.mock.test","daily_limit":4}')
assert_eq "$S" "200" "a key can be stored"
status "$BASE/api/secrets" "${AUTH[@]}" > /dev/null
assert_json "$TMP/out.json" '[.data[].name] | tojson' '["MOCK_KEY"]' "keys are listed by name"
grep -q "mock-key-123" "$TMP/out.json" && fail "key secrecy" "value returned" || ok "a stored key is never returned"
status "$BASE/api/secrets" "${AUTH2[@]}" > /dev/null
assert_json "$TMP/out.json" '.data | length' '0' "other user can't see my keys"

S=$(put_source k '{"mode":"live","url":"https://api.mock.test/items","auth":{"secret":"MOCK_KEY"}}'); assert_eq "$S" "400" "a keyed source must list its fields"
S=$(put_source k '{"mode":"live","url":"https://example.com/items","auth":{"secret":"MOCK_KEY"},"fields":["a"]}'); assert_eq "$S" "400" "a key can't go to another host"
S=$(put_source search '{"mode":"live","url":"https://api.mock.test/items?fixed=1","auth":{"secret":"MOCK_KEY"},"fields":["query","fixed","authorized"],"params":{"q":{"max_length":10}},"daily_limit":2}')
assert_eq "$S" "200" "a live source can be added"
LIVE=("${VIEWER[@]}" -H "X-Htmlbin-Active: 1")
S=$(status "$BASE/p/$SLUG/data/search?q=hi" "${VIEWER[@]}"); assert_eq "$S $(code)" "403 needs_click" "a live call needs a click"
S=$(status "$BASE/p/$SLUG/data/search?fixed=2" "${LIVE[@]}"); assert_eq "$S" "400" "a visitor can't change a fixed parameter"
S=$(status "$BASE/p/$SLUG/data/search?q=12345678901" "${LIVE[@]}"); assert_eq "$S" "400" "parameter length is limited"
S=$(status "$BASE/p/$SLUG/data/search?q=hi" "${LIVE[@]}")
assert_eq "$S $(jq -c .data < "$TMP/out.json")" '200 {"query":"hi","fixed":"1","authorized":true}' "a live call sends the key and returns listed fields"
status "$BASE/p/$SLUG/data/search?q=hi" "${LIVE[@]}" > /dev/null
S=$(status "$BASE/p/$SLUG/data/search?q=hi" "${LIVE[@]}"); assert_eq "$S $(code)" "429 daily_quota_exceeded" "a source stops at its daily limit"

put_source echo '{"mode":"feed","url":"https://api.mock.test/echo","auth":{"secret":"MOCK_KEY"},"fields":["sent"]}' > /dev/null
assert_json "$TMP/out.json" '(.data == null) and (.last_error | contains("contained the key"))' 'true' "a reply that repeats the key is refused"
put_source echo '{"mode":"feed","url":"https://api.mock.test/items","auth":{"secret":"MOCK_KEY"},"fields":["authorized"]}' > /dev/null
assert_json "$TMP/out.json" '.data.authorized' 'true' "a feed can use a key"
put_source echo '{"mode":"feed","url":"https://api.mock.test/items","auth":{"secret":"MOCK_KEY"},"fields":["authorized"]}' > /dev/null
assert_json "$TMP/out.json" '.last_error | contains("daily limit")' 'true' "a key stops at its own daily limit"

S=$(status "$SRC" "${AUTH2[@]}"); assert_eq "$S" "403" "other user can't read my sources"
S=$(status -X PUT "$SRC/x" "${AUTH2[@]}" -d '{"mode":"feed","url":"https://api.mock.test/items"}'); assert_eq "$S" "403" "other user can't add a source"
put_source s5 '{"mode":"feed","url":"https://api.mock.test/items"}' > /dev/null
S=$(put_source s6 '{"mode":"feed","url":"https://api.mock.test/items"}'); assert_eq "$S $(code)" "429 quota_exceeded" "sources per drop are capped"
S=$(status -X DELETE "$SRC/news" "${AUTH[@]}"); assert_eq "$S" "204" "a source can be removed"
S=$(status -X DELETE "$BASE/api/secrets/MOCK_KEY" "${AUTH[@]}"); assert_eq "$S" "204" "a key can be removed"

curl -s -X POST "$BASE/api/drops/$SLUG/passcode" "${AUTH[@]}" -d '{"passcode":"e2e-secret"}' > /dev/null
S=$(status "$BASE/p/$SLUG/data/s5" "${VIEWER[@]}"); assert_eq "$S $(code)" "401 passcode_required" "a locked page's data is locked too"
S=$(status "$BASE/p/$SLUG/data/s5" "${VIEWER[@]}" -b "$TMP/cookies"); assert_eq "$S" "200" "unlocking the page unlocks its data"

# ---------------------------------------------------------------------------
section "7. cleanup"
# ---------------------------------------------------------------------------
status -X DELETE "$BASE/api/drops/$SLUG" "${AUTH2[@]}" > /dev/null
status "$BASE/api/drops/$SLUG/responses" "${AUTH[@]}" > /dev/null
assert_json "$TMP/out.json" '.data | length > 0' 'true' "a refused delete leaves the answers alone"
DCODE=$(curl -s -o /dev/null -w "%{http_code}" -X DELETE "$BASE/api/drops/$SLUG" \
  -H "Authorization: Bearer $TOKEN")
assert_eq "$DCODE" "204" "DELETE /api/drops/:slug returns 204 No Content"

GONE=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/p/$SLUG")
assert_eq "$GONE" "404" "after delete, /p/:slug is 404"

GONE_RAW=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/p/$SLUG/raw")
assert_eq "$GONE_RAW" "404" "after delete, /raw is 404"

AGAIN=$(curl -s -o /dev/null -w "%{http_code}" -X DELETE "$BASE/api/drops/$SLUG" \
  -H "Authorization: Bearer $TOKEN")
assert_eq "$AGAIN" "404" "deleting it again is 404"

# ---------------------------------------------------------------------------
section "results"
# ---------------------------------------------------------------------------
TOTAL=$((PASS + FAIL))
if [ "$FAIL" -eq 0 ]; then
  printf "${G}${B}all %d checks passed${X}\n" "$TOTAL"
  exit 0
else
  printf "${R}${B}%d/%d failed${X}\n" "$FAIL" "$TOTAL"
  exit 1
fi
