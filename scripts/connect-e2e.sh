#!/usr/bin/env bash
# End-to-end test for connectors (MCP servers a page reads through) and git
# access. Uses its own accounts, so it can run beside agent-e2e.sh.
# The *.mock.test servers are answered in-process, only under "dev-mock".
#
# Usage: BASE_URL=http://localhost:8787 ./scripts/connect-e2e.sh
set -u
BASE="${BASE_URL:-http://localhost:8787}"
PASS=0; FAIL=0
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
ok()   { PASS=$((PASS+1)); printf "  \033[32m✓\033[0m %s\n" "$1"; }
fail() { FAIL=$((FAIL+1)); printf "  \033[31m✗ %s — %s\033[0m\n" "$1" "$2"; }
eq()   { if [ "$1" = "$2" ]; then ok "$3"; else fail "$3" "got=$1 want=$2"; fi; }
has()  { if grep -q -- "$2" "$1"; then ok "$3"; else fail "$3" "missing: $2"; fi; }
hasnt(){ if grep -q -- "$2" "$1"; then fail "$3" "found: $2"; else ok "$3"; fi; }
section() { printf "\n\033[1m%s\033[0m\n" "$1"; }
O="$TMP/out"
j() { jq -r "$1" < "$O"; }
status() { curl -s -o "$O" -w "%{http_code}" "$@"; }

# Sign in as a mock GitHub user and print a token.
sign_in() {
  curl -s -X POST "$BASE/api/auth/start" -H "Content-Type: application/json" -d '{}' > "$TMP/s"
  local code poll f="$TMP/approve"; code=$(jq -r .code "$TMP/s"); poll=$(jq -r .poll_token "$TMP/s")
  curl -sL -o "$f" "$BASE/auth/github/start?code=$code&mock_login=$1"
  local args=(); for k in code github_user_id github_login expires_at signature; do
    args+=(--data-urlencode "$k=$(sed -n "s/.*name=\"$k\" value=\"\([^\"]*\)\".*/\1/p" "$f" | head -1)"); done
  curl -s -o /dev/null -X POST "$BASE/auth/github/approve" "${args[@]}" -d decision=approve
  curl -s "$BASE/api/auth/poll?token=$poll" | jq -r .api_token
}
RUN="$RANDOM$RANDOM"; ME="conn-$RUN"; OTHER="other-$RUN"
TOKEN=$(sign_in "$ME"); TOKEN2=$(sign_in "$OTHER")
JSON=(-H "Content-Type: application/json"); A=(-H "Authorization: Bearer $TOKEN" "${JSON[@]}"); A2=(-H "Authorization: Bearer $TOKEN2" "${JSON[@]}")
V=(-H "X-Htmlbin-Viewer: 1"); LIVE=("${V[@]}" -H "X-Htmlbin-Active: 1")
ORIGIN=(-H "Origin: $BASE")
new_drop() { jq -n --arg h "$1" '{title:"Connected",html:$h}' | curl -s -X POST "$BASE/api/drops" "${A[@]}" -d @- | jq -r .slug; }

# ask <json>  → sets URL to the link for the owner's browser
ask() { S=$(status -X POST "$BASE/api/connect" "${A[@]}" -d "$1"); URL=$(j '.connect_url // empty'); STATUS_URL=$(j '.status_url // empty'); }
# browser <login>  → prove who is at the browser, with a fresh cookie jar
browser() { rm -f "$TMP/jar"; S=$(status -L -b "$TMP/jar" -c "$TMP/jar" "$URL/github?mock_login=$1"); }
press() { status -L -b "$TMP/jar" -c "$TMP/jar" "${ORIGIN[@]}" -X POST "$URL/$1" "${@:2}"; }
# What the sign-in service would send the browser back with. $1 = kind of token.
come_back() {
  local link; link=$(grep -o 'https://auth.mock.test/authorize[^"]*' "$O" | head -1 | sed 's/&amp;/\&/g')
  STATE=$(sed 's/.*[?&]state=\([^&]*\).*/\1/' <<< "$link"); local ch; ch=$(sed 's/.*[?&]code_challenge=\([^&]*\).*/\1/' <<< "$link")
  BACK="$BASE/connect/callback?state=$STATE&code=$1.$ch"
}
visit() { status -L -b "$TMP/jar" -c "$TMP/jar" "$1"; }
ISS='&iss=https%3A%2F%2Fauth.mock.test'
connect_oauth() { # name kind
  ask "{\"kind\":\"connector\",\"name\":\"$1\",\"url\":\"https://mcp.mock.test/mcp\",\"tools\":[\"query_stats\",\"purge_all\",\"leak\"]}"
  browser "$ME"; press start > /dev/null; come_back "$2"; visit "$BACK$ISS" > /dev/null
  S=$(press approve -d decision=approve -d tool=query_stats -d tool=purge_all -d tool=leak)
}

section "1. asking"
eq "$(status -X POST "$BASE/api/connect" "${JSON[@]}" -d '{}')" 401 "asking needs a token"
for b in '{"kind":"connector","name":"x","url":"http://mcp.mock.test/mcp"}' '{"kind":"connector","name":"x","url":"https://127.0.0.1/mcp"}' \
         '{"kind":"connector","name":"x","url":"https://mcp.mock.test/mcp?key=1"}' '{"kind":"connector","name":"Bad Name","url":"https://mcp.mock.test/mcp"}' \
         '{"kind":"key","name":"K","host":"localhost"}' '{"kind":"other"}'; do ask "$b"; eq "$S" 400 "refused: $b"; done
ask '{"kind":"key","name":"OLD_KEY","host":"old.mock.test","value":"mock-key-123"}'
eq "$S $(j '.error.message | contains("owner types it")')" "400 true" "an agent can't pass the key along"

section "2. keys are typed by the owner"
ask '{"kind":"key","name":"OLD_KEY","host":"old.mock.test"}'; eq "$S" 201 "agent gets a link"
eq "$(status "$URL")" 200 "link opens"; hasnt "$O" 'name="value"' "no key field before proving who you are"
eq "$(status "${ORIGIN[@]}" -X POST "$URL/key" -d value=mock-key-123)" 403 "a key can't be posted without proof"
browser "$OTHER"; eq "$S" 403 "someone else's GitHub account is refused"
eq "$(press key -d value=mock-key-123)" 403 "and they can't go on"
browser "$ME"; eq "$S" 200 "the owner gets in"; has "$O" 'name="value"' "and sees the key field"
eq "$(status -b "$TMP/jar" -H "Origin: https://evil.example" -X POST "$URL/key" -d value=mock-key-123)" 403 "another site can't post the form"
eq "$(status -b "$TMP/jar" -H "Origin: null" -X POST "$URL/key" -d value=mock-key-123)" 403 "a published page can't post the form"
eq "$(press key -d value=mock-key-123)" 200 "key saved"; hasnt "$O" mock-key-123 "the key isn't shown back"
status "$STATUS_URL" "${A[@]}" > /dev/null; eq "$(j .status)" "done" "agent sees it is done"
eq "$(status "$STATUS_URL" "${A2[@]}")" 404 "another account can't see the request"
eq "$(status -b "$TMP/jar" "$URL")" 410 "the link works once"
status "$BASE/api/secrets" "${A[@]}" > /dev/null; eq "$(j '.data[0] | "\(.name) \(.host)"')" "OLD_KEY old.mock.test" "key is stored for its host"

section "3. signing in to a server"
ask '{"kind":"connector","name":"stats","url":"https://mcp.mock.test/mcp","tools":["query_stats","purge_all"]}'; browser "$ME"
eq "$(press start)" 200 "server is contacted"; has "$O" "Sign in at auth.mock.test" "owner sees where they will sign in"
come_back code; has "$O" "resource=https%3A%2F%2Fmcp.mock.test%2Fmcp" "asks for a token for this server only"; has "$O" "code_challenge_method=S256" "uses PKCE"
cp "$TMP/jar" "$TMP/good"; rm -f "$TMP/jar"
eq "$(visit "$BACK$ISS")" 403 "another browser can't finish the sign-in"
cp "$TMP/good" "$TMP/jar"; press start > /dev/null; come_back code
eq "$(visit "$BACK&iss=https%3A%2F%2Fevil.example")" 400 "a reply from the wrong service is refused"
eq "$(visit "$BACK$ISS")" 403 "and that sign-in can't be reused"
press start > /dev/null; come_back code; eq "$(visit "$BACK")" 400 "a reply with no issuer is refused when one was promised"
press start > /dev/null; come_back code
eq "$(visit "${BACK}x$ISS")" 502 "a sign-in with the wrong proof is refused"
press start > /dev/null; come_back code; eq "$(visit "$BACK$ISS")" 200 "sign-in completes"
has "$O" "may change things" "tools that may change things are marked"; hasnt "$O" 'value="leak"' "tools the agent didn't ask for aren't offered"
has "$O" 'value="query_stats" checked' "a read-only tool is ticked"; hasnt "$O" 'value="purge_all" checked' "a changing tool is not"
eq "$(press approve -d decision=approve)" 400 "nothing ticked, nothing connected"
eq "$(press approve -d decision=approve -d tool=leak)" 400 "a tool can't be slipped in"
eq "$(press approve -d decision=approve -d tool=query_stats)" 200 "approved"
status "$BASE/api/connectors" "${A[@]}" > /dev/null
eq "$(j '.data[0] | "\(.name) \(.auth) \(.status) \(.tools | map(.name) | join(","))"')" "stats oauth active query_stats" "connector lists only what was ticked"
hasnt "$O" "mock-access" "tokens are never returned"; hasnt "$O" "mock-refresh" "nor the renewal token"
status "$BASE/api/connectors" "${A2[@]}" > /dev/null; eq "$(j '.data | length')" 0 "another account can't see it"
ask '{"kind":"connector","name":"evil","url":"https://evil.mock.test/mcp"}'; browser "$ME"
eq "$(press start)" 502 "a server can't ask for another server's token"; has "$O" "different service" "and the owner is told why"
ask '{"kind":"connector","name":"no","url":"https://open.mock.test/mcp"}'; browser "$ME"; press start > /dev/null
press approve -d decision=decline > /dev/null; status "$STATUS_URL" "${A[@]}" > /dev/null; eq "$(j .status)" "declined" "the owner can decline"

section "4. pages reading through a connector"
SLUG=$(new_drop "<p>one</p>"); SRC="$BASE/api/drops/$SLUG/sources"
put() { S=$(status -X PUT "$SRC/$1" "${A[@]}" -d "$2"); }
Q='"connector":"stats","tool":"query_stats"'
status -X POST "$BASE/api/connectors/stats/test" "${A[@]}" -d '{"tool":"query_stats","arguments":{"days":7}}' > /dev/null
eq "$(j '"\(.data.days) \(.data.rows[1].visits) \(.notice | contains("untrusted"))"')" "7 34 true" "agent can look at a tool's real reply"
eq "$(status -X POST "$BASE/api/connectors/stats/test" "${A[@]}" -d '{"tool":"purge_all"}')" 502 "but not call a tool that wasn't approved"
eq "$(status -X POST "$BASE/api/connectors/stats/test" "${A2[@]}" -d '{"tool":"query_stats"}')" 502 "nor someone else's connector"
put w "{\"mode\":\"feed\",$Q}"; eq "$S" 400 "fields must be listed"
put w "{\"mode\":\"feed\",$Q,\"fields\":[\"rows[].visits\"]}"; eq "$S $(j '.error.message | contains("passcode")')" "400 true" "an open page needs a passcode or public: true"
put w "{\"mode\":\"feed\",\"connector\":\"stats\",\"tool\":\"purge_all\",\"fields\":[\"text\"],\"public\":true}"; eq "$S" 400 "an unapproved tool is refused"
put w "{\"mode\":\"feed\",$Q,\"arguments\":{\"region\":\"eu\"},\"fields\":[\"region\",\"rows[].day\",\"rows[].visits\"],\"public\":true}"
eq "$S $(j '.data | tojson')" '200 {"region":"eu","rows":[{"day":"Mon","visits":12},{"day":"Tue","visits":34}]}' "a feed keeps only listed fields"
status "$BASE/p/$SLUG/data/w" "${V[@]}" > /dev/null; eq "$(j '.data.rows[0].visits')" 12 "visitors read it"; hasnt "$O" "private@example.com" "private fields stay private"
put l "{\"mode\":\"live\",$Q,\"arguments\":{\"region\":\"eu\"},\"params\":{\"region\":{}},\"fields\":[\"region\"],\"public\":true}"; eq "$S" 400 "a visitor can't be given a fixed argument"
put l "{\"mode\":\"live\",$Q,\"arguments\":{\"days\":3},\"params\":{\"region\":{\"max_length\":5}},\"fields\":[\"region\",\"days\"],\"public\":true}"; eq "$S" 200 "a live source can take a visitor's input"
eq "$(status "$BASE/p/$SLUG/data/l?region=us" "${LIVE[@]}") $(j '.data | tojson')" '200 {"region":"us","days":3}' "a live call works, header arguments included"
eq "$(status "$BASE/p/$SLUG/data/l?days=9" "${LIVE[@]}")" 400 "a visitor can't change a fixed argument"

curl -s -X POST "$BASE/api/drops/$SLUG/passcode" "${A[@]}" -d '{"passcode":"e2e-secret"}' > /dev/null
put p "{\"mode\":\"feed\",$Q,\"fields\":[\"rows[].visits\"]}"; eq "$S" 200 "behind a passcode, no public flag is needed"
eq "$(status "$BASE/p/$SLUG/data/p" "${V[@]}")" 401 "a locked page's data is locked"
curl -s -X POST "$BASE/api/drops/$SLUG/passcode" "${A[@]}" -d '{"passcode":""}' > /dev/null
eq "$(status "$BASE/p/$SLUG/data/p" "${V[@]}")" 403 "removing the passcode doesn't expose the data"

section "5. unsafe tools, renewals and older servers"
connect_oauth all code; eq "$S" 200 "all three tools approved"
SLUG2=$(new_drop "<p>two</p>"); SRC="$BASE/api/drops/$SLUG2/sources"
P='"connector":"all","tool":"purge_all","fields":["text"],"public":true'
put x "{\"mode\":\"live\",$P}"; eq "$S" 400 "a visitor can never set off a tool that may change things"
put x "{\"mode\":\"feed\",$P}"; eq "$S $(j .data.text)" "200 purged" "but it can run on a schedule"
put x '{"mode":"feed","connector":"all","tool":"leak","fields":["text"],"public":true}'
eq "$(j '(.data == null) and (.last_error | contains("credential"))')" true "a reply that repeats the credential is refused"
connect_oauth short short
R='"tool":"query_stats","fields":["token"],"public":true'
for i in 1 2 3 4 5; do curl -s -X POST "$BASE/api/connectors/short/test" "${A[@]}" -d '{"tool":"query_stats"}' | jq -r .data.token > "$TMP/r$i" & done; wait
eq "$(cat "$TMP"/r[1-5] | sort -u)" renewed "five calls at once renew the sign-in without tripping each other"
connect_oauth dead dead
put d "{\"mode\":\"feed\",\"connector\":\"dead\",$R}"; eq "$(j '(.data == null) and (.last_error | contains("renewed by"))')" true "a sign-in that can't be renewed says so"
status "$BASE/api/connectors" "${A[@]}" > /dev/null; eq "$(j '.data[] | select(.name=="dead") | .status')" needs_reconnect "and the agent can see it"
connect_oauth dead code; put d "{\"mode\":\"feed\",\"connector\":\"dead\",$R}"; eq "$(j .data.token)" first "connecting again fixes it"
ask '{"kind":"connector","name":"old","url":"https://old.mock.test/mcp","auth":{"secret":"OLD_KEY"},"tools":["query_stats"]}'; browser "$ME"
press start > /dev/null; eq "$(press approve -d decision=approve -d tool=query_stats)" 200 "an older server with a key connects"
put o "{\"mode\":\"feed\",\"connector\":\"old\",$R}"; eq "$S $(j .data.token)" "200 key" "and answers"
eq "$(status -X DELETE "$BASE/api/connectors/all" "${A2[@]}")" 404 "another account can't disconnect it"
eq "$(status -X DELETE "$BASE/api/connectors/all" "${A[@]}")" 204 "the owner can"
curl -s -o "$O" "$BASE/.well-known/oauth-client.json"; eq "$(j .client_id)" "$BASE/.well-known/oauth-client.json" "client document names itself"

curl -s -D "$TMP/h" "$BASE/connect/callback" > "$O"; hasnt "$O" "/sentry.js" "no monitoring script on the page where a key is typed"
has "$TMP/h" "default-src 'none'" "and its policy blocks every script"

section "6. git"
export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=me GIT_AUTHOR_EMAIL=me@example.com GIT_COMMITTER_NAME=me GIT_COMMITTER_EMAIL=me@example.com
G="$TMP/git"; mkdir "$G"; SLUG3=$(new_drop "<p>v1</p>")
publish() { jq -n --arg h "$1" '{html:$h}' | curl -s -X PUT "$BASE/api/drops/$SLUG3" "${A[@]}" -d @- | jq -r .latest_version; }
publish "<p>v2</p>" > /dev/null
HOSTPART="${BASE#*://}"; REMOTE="${BASE%%://*}://x:$TOKEN@$HOSTPART/p/$SLUG3.git"; REMOTE2="${BASE%%://*}://x:$TOKEN2@$HOSTPART/p/$SLUG3.git"
run() { git "$@" > "$TMP/gitlog" 2>&1; }
run clone "$BASE/p/$SLUG3.git" "$G/none"; eq "$?" 128 "cloning needs a token"
run clone "$REMOTE2" "$G/none"; eq "$?" 128 "someone else's token can't clone"
run clone "$REMOTE" "$G/a"; eq "$? $(git -C "$G/a" log --format=%s | paste -sd,)" "0 Version 2,Version 1" "clone brings every version"
eq "$(cat "$G/a/index.html")" "<p>v2</p>" "with the latest page checked out"
run -C "$G/a" fsck --strict; eq "$?" 0 "the repo is valid git"
publish "<p>v3</p>" > /dev/null; run -C "$G/a" pull; eq "$(cat "$G/a/index.html")" "<p>v3</p>" "pull brings a version published through the API"
raw() { curl -s "$BASE/p/$SLUG3/raw?n=$RANDOM" | grep -o '<p>[^<]*</p>'; }
latest() { curl -s "$BASE/api/drops/$SLUG3" "${A[@]}" | jq -r .latest_version; }
commit() { git -C "$1" add -A; git -C "$1" commit -qm "$2"; }
echo "<p>pushed</p>" > "$G/a/index.html"; mkdir "$G/a/src"; echo notes > "$G/a/src/notes.md"; commit "$G/a" "Edit by hand"
run -C "$G/a" push; eq "$? $(latest) $(raw)" "0 4 <p>pushed</p>" "a push publishes the next version at the same link"
echo more >> "$G/a/src/notes.md"; commit "$G/a" notes; run -C "$G/a" push; eq "$? $(latest)" "0 4" "a push that doesn't change the page adds no version"
publish "<p>v5</p>" > /dev/null
echo "<p>late</p>" > "$G/a/index.html"; commit "$G/a" late; run -C "$G/a" push; eq "$? $(raw)" "1 <p>v5</p>" "a push can't overwrite a version it hasn't seen"
run -C "$G/a" reset --hard origin/main; run -C "$G/a" pull
eq "$(cat "$G/a/index.html") $(tail -1 "$G/a/src/notes.md")" "<p>v5</p> more" "pull keeps the owner's other files"
run -C "$G/a" rm index.html; commit "$G/a" gone; run -C "$G/a" push; S=$?; cp "$TMP/gitlog" "$O"
eq "$S $(latest)" "1 5" "a push without index.html is refused"; has "$O" "index.html is missing" "and git prints why"
run -C "$G/a" reset --hard HEAD~1; run clone "$REMOTE" "$G/b"; eq "$(git -C "$G/b" rev-parse HEAD)" "$(git -C "$G/a" rev-parse HEAD)" "and leaves the page as it was"
head -c 2200000 /dev/zero | tr '\0' x > "$G/a/index.html"; commit "$G/a" big; run -C "$G/a" push; eq "$? $(latest)" "1 5" "a page over 2 MB is refused"
run -C "$G/a" reset --hard HEAD~1; run -C "$G/a" push origin HEAD:refs/heads/other; eq "$?" 1 "only main can be pushed"
run -C "$G/a" push origin :main; eq "$?" 1 "main can't be deleted"
head -c 1800000 /dev/urandom | base64 -w0 | head -c 1900000 > "$G/a/index.html"; commit "$G/a" large; run -C "$G/a" push; eq "$? $(latest)" "0 6" "a push too large for one request works"
for i in $(seq 40); do git -C "$G/a" commit -q --allow-empty -m "local $i"; done
publish "<p>v7</p>" > /dev/null; run -C "$G/a" fetch; eq "$?" 0 "a long negotiation, which git compresses, works"
run -C "$G/a" reset --hard origin/main
H='!f() { echo username=x; echo "password=$(cat '"$TMP"'/tok)"; }; f'; printf %s "$TOKEN" > "$TMP/tok"
run clone -c "credential.$BASE.helper=$H" "$BASE/p/$SLUG3.git" "$G/h"; eq "$? $(grep -c "$TOKEN" "$G/h/.git/config")" "0 0" "a credential helper keeps the token out of the clone"
git init -q --bare "$G/elsewhere"; run -C "$G/a" push "$G/elsewhere" main; eq "$? $(git -C "$G/elsewhere" log --format=%s main | tail -1)" "0 Version 1" "the whole history moves to another git host"
status "$BASE/api/drops/$SLUG3" "${A[@]}" > /dev/null; hasnt "$O" "artifacts" "the API doesn't mention the storage"
curl -s -o /dev/null -X DELETE "$BASE/api/drops/$SLUG3/v/2" "${A[@]}"; run clone "$REMOTE" "$G/c"
eq "$? $(git -C "$G/c" log --format=%s | paste -sd,) $(git -C "$G/c" log --all -p | grep -c '<p>v2</p>')" "0 Version 7,Version 6,Version 5,Version 4,Version 3,Version 1 0" "a deleted version is gone from history"
for i in 1 2 3; do git clone -q "$REMOTE" "$G/p$i" 2>/dev/null & done; wait
eq "$(cat "$G"/p[1-3]/.git/refs/heads/main 2>/dev/null | sort | uniq -c | awk '{print $1}')" 3 "clones at the same time agree"
SLUG4=$(new_drop "<p>x</p>"); for i in 1 2 3; do git clone -q "${REMOTE/$SLUG3/$SLUG4}" "$G/q$i" 2>/dev/null & done; wait
eq "$(cat "$G"/q[1-3]/.git/refs/heads/main 2>/dev/null | sort | uniq -c | awk '{print $1}')" 3 "even when they are the first"
curl -s -o /dev/null -X DELETE "$BASE/api/drops/$SLUG3" "${A[@]}"; run clone "$REMOTE" "$G/d"; eq "$?" 128 "a deleted page can't be cloned"

printf "\n"; for s in "$SLUG" "$SLUG2" "$SLUG4"; do curl -s -o /dev/null -X DELETE "$BASE/api/drops/$s" "${A[@]}"; done
if [ "$FAIL" = 0 ]; then echo "all $PASS checks passed"; else echo "$FAIL failed, $PASS passed"; exit 1; fi
