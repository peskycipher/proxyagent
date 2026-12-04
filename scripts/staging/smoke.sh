#!/usr/bin/env bash
# Read-only smoke for a deployed environment.
#
# No signup, no purchase, no chat: every request is a GET a signed-out visitor
# could make. That keeps it safe to run against production after a release.
#
#   BASE_URL               origin to test, e.g. https://staging.proxyagent.rent
#   EXPECT_ACCESS=1|0      expect a Cloudflare Access gate in front
#   EXPECT_HEALTH=1|0      expect /api/health to answer {"ok":true}
#   CF_ACCESS_CLIENT_ID    service token, required when EXPECT_ACCESS=1
#   CF_ACCESS_CLIENT_SECRET
set -euo pipefail

: "${BASE_URL:?set BASE_URL}"
EXPECT_ACCESS="${EXPECT_ACCESS:-0}"
EXPECT_HEALTH="${EXPECT_HEALTH:-1}"
BASE="${BASE_URL%/}"

fail() { echo "smoke: FAIL $*" >&2; exit 1; }

if [ "$EXPECT_ACCESS" = "1" ]; then
  : "${CF_ACCESS_CLIENT_ID:?set CF_ACCESS_CLIENT_ID}"
  : "${CF_ACCESS_CLIENT_SECRET:?set CF_ACCESS_CLIENT_SECRET}"
  AUTH=(-H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET")
else
  AUTH=()
fi

# The gate is the outermost control. Check it before anything that assumes a
# reachable origin, because a bypass here means every later check tested the
# wrong door.
if [ "$EXPECT_ACCESS" = "1" ]; then
  code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/")
  [ "$code" = "302" ] || fail "unsigned request to / returned $code, expected 302 to Access"
  loc=$(curl -s -o /dev/null -D - "$BASE/" | tr -d '\r' | awk 'tolower($1)=="location:"{print $2}')
  case "$loc" in
    *cloudflareaccess.com*) ;;
    *) fail "302 did not point at cloudflareaccess.com (got: ${loc:-none})" ;;
  esac
  echo "smoke: ok Access gate redirects unsigned requests"
fi

code=$(curl -s -o /tmp/smoke-root.html -w '%{http_code}' "${AUTH[@]}" "$BASE/")
[ "$code" = "200" ] || fail "/ returned $code with Access credentials"
grep -q "$BASE" /tmp/smoke-root.html || fail "/ canonical does not name $BASE"
echo "smoke: ok / is 200 and canonical points at $BASE"

code=$(curl -s -o /tmp/smoke-login.html -w '%{http_code}' "${AUTH[@]}" "$BASE/login")
[ "$code" = "200" ] || fail "/login returned $code"
echo "smoke: ok /login is 200"

code=$(curl -s -o /dev/null -w '%{http_code}' "${AUTH[@]}" "$BASE/api/me")
[ "$code" = "401" ] || fail "/api/me without a session returned $code, expected 401"
echo "smoke: ok /api/me refuses an unsigned client"

if [ "$EXPECT_HEALTH" = "1" ]; then
  body=$(curl -s "${AUTH[@]}" "$BASE/api/health")
  [ "$body" = '{"ok":true}' ] || fail "/api/health returned $body"
  echo "smoke: ok /api/health is {\"ok\":true}"
fi

echo "smoke: all checks passed"
