# Release

Production deploys from a reviewed, manual dispatch of a commit that staging
has already run. Nothing promotes itself.

## Order

1. **Merge to `main`.** `check` runs typecheck, lint, and tests. On success,
   `deploy-staging` builds and deploys the merge commit to
   `proxy-agent-staging` and runs the read-only smoke.
2. **Verify the user flow on staging.** Sign in through Access with a seeded
   account and exercise what changed. Billing changes: use a known balance.
   Payment changes: staging has no rails, so rely on the unit tests and do not
   expect a live invoice.
3. **Record the current production version.** The workflow prints it before
   deploying; keep that line. It is the rollback target.
4. **Dispatch `deploy-production`** with `ref` set to the merge commit SHA and
   `dry_run: false`. A required reviewer approves the environment. The job
   re-runs the checks on that SHA, builds with production build vars, deploys,
   and smokes.
5. **Watch for 15 minutes.** `npx wrangler tail proxy-agent` plus the alert
   channel. If the error rate or a user-facing check fails, roll back.
6. **Roll back by version id** with the workflow's `rollback_version` input, or
   `npx wrangler rollback <version-id> --name proxy-agent`. Then revert the bad
   commit on `main`, or the next release reintroduces it.

## What a rollback does and does not do

- It restores the previous **code**. D1 writes and secret changes stay.
- The schema is additive and old code ignores new columns, so a code rollback
  after an additive change is safe. A destructive schema change needs expand and
  contract across two releases, never a rollback.
- A secret set with `wrangler secret put` takes effect immediately and is not
  reverted by a code rollback. Restore the previous value instead.
- `wrangler rollback` needs a version id from `wrangler deployments list`.

## Build inputs

The build is not the same artifact as staging: `BASE_URL`,
`NEXT_PUBLIC_TURNSTILE_SITE_KEY`, and the SSO client IDs are read during static
generation. The same commit is rebuilt for production with production values.
That is why promotion is by commit, not by copying the staging bundle.

`npm run build:worker` on a clean checkout needs those values from the
environment (the `production` GitHub environment supplies them). This machine's
manual build has historically fallen back to `.env.production`, which CI does
not have.

## Route check

`wrangler.jsonc` does not currently declare `proxyagent.rent`; the hostname is
attached in the Cloudflare dashboard. The production workflow fails when the
config does not name the hostname, precisely so a config-driven deploy cannot
detach the live site. Before the first workflow deploy, codify the existing
attachment at the top level of `wrangler.jsonc` and confirm with
`npx wrangler deploy --dry-run --name proxy-agent` that no route change is
reported.
