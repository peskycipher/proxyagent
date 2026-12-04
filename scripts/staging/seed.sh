#!/usr/bin/env bash
# Apply the synthetic staging seed to the staging database, and nowhere else.
#
# The target is asserted twice before any SQL runs: the database name must be
# the staging one, and the write resolves `DB` from the staging environment in
# wrangler.jsonc. A missing `env.staging` block therefore fails here instead of
# silently picking the top-level (production) binding, which is what `--remote`
# alone would do.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

WANT_DB="proxy-agent-db-staging"

npx wrangler d1 info "$WANT_DB" --json | jq -e --arg n "$WANT_DB" '.name == $n' >/dev/null || {
  echo "seed: $WANT_DB not found or wrong target; refusing" >&2
  exit 1
}

tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
node scripts/staging/seed.mjs >"$tmp"

# The second half of the target check: `--env staging` makes Wrangler resolve
# the `DB` binding from the staging config, so the statement cannot land on the
# production database even if the name check above were fooled.
npx wrangler d1 execute DB --remote --env staging --file "$tmp"

echo "seed: applied to $WANT_DB (alice@staging.invalid, bob@staging.invalid; 3600s each)"
