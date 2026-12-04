# Plan: staging environment

Date: 2026-12-05
State: implemented and deployed (S0-S4). Cloudflare Access is live on
staging.proxyagent.rent and CI deploys on every merge. One Phase 0 item remains:
an Access service token for the signed-in smoke checks.

## Goal

A persistent staging deployment at `staging.proxyagent.rent` that runs the same commit and schema as production, with its own Worker, D1 database, secrets, model backend, and Turnstile widget. Development and testing happen there. The production Worker is written only by the promotion workflow.

The smallest change that meets this goal is one Wrangler environment, one new D1 database, one new Worker, Cloudflare Access in front, and a CI job that deploys `main` to staging. No second repository, no second CI system, and no per-PR environment fleet.

## What changes

- `scripts/modal/qwen38_strata.py` resolves the model volume from an explicit Modal environment.
- `wrangler.jsonc` gains an `env.staging` block with its own D1 binding, vars, custom domain, and telemetry setting.
- `package.json` gains `build:staging`, `deploy:staging`, and `release:staging`.
- `.github/workflows/check.yml` gains a `deploy-staging` job that runs after `check` on `main`.
- `.github/workflows/deploy-production.yml` is added for manual, environment-gated production promotion and rollback.
- `scripts/staging/assert-clean-build-env.mjs` refuses a staging build from a tree that contains production env files.
- `scripts/staging/seed.mjs` and `scripts/staging/seed.sh` create synthetic staging accounts and credits.
- `scripts/staging/smoke.sh` checks Access, the Worker, and the database without writing data.
- `src/app/api/health/route.ts` returns `{ ok: true }` after one database query against a declared table. It initializes the schema on a fresh D1 database and gives CI a deterministic readiness probe.
- `docs/runbooks/staging.md` and `docs/runbooks/release.md` record access, seeding, refresh, smoke, secret rotation, release, and rollback steps.

## PR order

| Id | Change | Depends on |
| --- | --- | --- |
| S0 | Pin the Modal model volume to the production environment | Phase 0 Modal environment |
| S1 | Staging Worker config, build scripts, build-env guard | S0, Phase 0 D1 and domain |
| S2 | CI deploy to staging after checks on `main`, read-only smoke | S1, Phase 0 GitHub environment |
| S3 | Health route, synthetic seed, runbook | S2 |
| S4 | Production promotion and rollback workflow | S2, S3, Phase 0 production audit |

## Dependency graph

```mermaid
flowchart LR
  P0[Phase 0: resources, Access, secrets] --> S0[S0: Modal volume pin]
  S0 --> S1[S1: staging config and guard]
  P0 --> S1
  S1 --> S2[S2: CI deploy to staging]
  S2 --> S3[S3: health, seed, smoke, runbook]
  S2 --> S4[S4: production promotion]
  S3 --> S4
  P0 --> S4
```

## Decisions

1. **One Worker, two Wrangler environments.** `wrangler.jsonc` stays the only deployment config. The top level remains production so existing commands keep their meaning. `env.staging` produces a separate Worker named `proxy-agent-staging`. A second repository or branch would duplicate the app and drift.
2. **Every stateful dependency is per environment.** Staging gets its own D1 database, `AUTH_SECRET`, `TURNSTILE_SECRET`, Turnstile widget, Modal environment, and email policy. The production database and production payment wallets are never reachable from staging. Sharing one database with an environment flag would put test writes and production writes in one failure domain.
3. **The model volume stays in the production Modal environment.** `qwen38-gguf` is one read-only artifact, not application state. The staging app mounts it by explicit `environment_name="main"` instead of copying 55 GB. The app, secret, and GPU stay in `staging`.
4. **No production data in staging by default.** Staging mirrors the schema and the deployment topology, not customer rows. Synthetic seed data is enough for UI, auth, and billing tests. A production snapshot is an exception for a data-specific bug, and it is scrubbed before import.
5. **Staging builds happen from a clean checkout.** OpenNext bundles `.env`, `.env.production`, `.env.local`, and `.env.production.local` into `next-env.mjs` inside the Worker. A local staging build from this working tree would embed production secrets as fallbacks. The build guard turns that into a hard failure. CI builds from a clean checkout, so the bundle carries no secrets.
6. **Promote the commit, not the build artifact.** `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, `BASE_URL`, and the SSO button flags are read during static generation, so the staging and production bundles differ. The same commit is rebuilt for production with production build vars. The staging run proves the commit, and the production build is reproducible from it.
7. **Access at the edge, app auth behind it.** Cloudflare Access protects the staging hostname before any request reaches the Worker. App login, sessions, and Turnstile still run, so auth behavior is tested faithfully. `workers_dev` and `preview_urls` are disabled so no alternate hostname bypasses Access.
8. **No payment rails in staging.** `CRYPTAPI_WALLETS_*` and `BTCPAY_*` stay unset. `purchasableCoins()` then returns an empty list and the purchase button is disabled. A staging purchase cannot create a real invoice or move real funds.
9. **Promotion is a manual, environment-gated dispatch.** Staging deploys automatically from `main`. Production deploys only from a chosen commit after the staging smoke and a human review. The workflow records the current production version before deploying so a rollback target exists.

## Hosting and environment requirements

- Cloudflare account with the `proxyagent.rent` zone, D1, Workers, Cloudflare Access, and Turnstile.
- One new D1 database in the same region as production (`OC`).
- One new Turnstile widget for `staging.proxyagent.rent`.
- One Modal environment named `staging`, with its own `qwen38-api-key` secret and a deployment of `scripts/modal/qwen38_strata.py`. The `qwen38-gguf` volume is mounted read-only from `main`.
- GitHub repository with Actions and protected environments named `staging` and `production`.
- Node 24 locally and in CI, matching `.github/workflows/check.yml`.
- No new server, container runtime, or database engine.

## Phase 0: resources and access

Complete these before the first staging deploy. They are not code changes.

- [ ] Create the staging D1 database and record its id.
  ```sh
  npx wrangler d1 create proxy-agent-db-staging --location oc
  npx wrangler d1 info proxy-agent-db-staging --json
  npx wrangler d1 time-travel info proxy-agent-db-staging --json
  ```
  Time Travel must return a bookmark. It is always on for this backend and needs no plan change. If it fails, stop and resolve that before relying on backups.

- [ ] Create the staging Turnstile widget. Dashboard, Turnstile, Add widget, hostname `staging.proxyagent.rent`. Record the sitekey and secret. Do not reuse the production widget.

- [ ] Create the Modal staging environment and its key. Do not deploy yet. The volume pin in S0 is required first.
  ```sh
  modal environment create staging
  modal environment update staging --set-web-suffix staging
  modal secret create qwen38-api-key LLAMA_API_KEY='wk-<staging-id>.ws-<staging-secret>' --env staging
  ```
  Production lives in the Modal `main` environment. The staging app will be a separate app in `staging`.

- [ ] Create the Cloudflare Access application. Zero Trust, Access, Applications, Add an application, Self-hosted. Domain `staging.proxyagent.rent`, path all. Policy `staging-team` allows the team's emails or IdP group. Session duration 24 hours. If the dashboard refuses a hostname that does not resolve yet, create it immediately after the first S1 deploy, before seeding or testing. That first deploy already has the staging secrets and app auth, and the staging database is empty, so the exposure window carries no data and no payment rail.

- [ ] Create the Access service token `staging-ci`. Add a second policy with action **Service Auth** that includes the token. A token under an Allow policy does not authenticate machines. Record the client id and client secret.
- [ ] After the first S1 deploy, verify the gate before doing anything else: `curl -sI https://staging.proxyagent.rent/` must return 302 to `cloudflareaccess.com`. If it returns 200, stop and fix Access before setting any seed data.

- [ ] Create the GitHub environment `staging`. Secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`, `STAGING_AUTH_SECRET` (the same value set on the Worker). Variables: `STAGING_BASE_URL=https://staging.proxyagent.rent`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY=<staging sitekey>`.

- [ ] Create the GitHub environment `production` with required reviewers. Add secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `AUTH_SECRET` (the value already on the production Worker), and OAuth client secrets only if the build needs them. Add variables `PROD_BASE_URL=https://proxyagent.rent`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY=<production sitekey>`, `GOOGLE_CLIENT_ID`, and `GITHUB_CLIENT_ID`. The two client IDs are public and only control whether the SSO buttons render; the OAuth client secrets stay in the Worker.

- [ ] Record how `proxyagent.rent` is attached. `wrangler.jsonc` declares no route for the top-level Worker, yet the site is live. Open the Cloudflare dashboard, Workers & Pages, `proxy-agent`, Settings, Domains & Routes, and record whether the host is a Custom Domain or a Route, plus any `workers.dev` URL.
- [ ] Codify the production attachment in `wrangler.jsonc` before S4. Add the matching top-level entry: `routes: [{ "pattern": "proxyagent.rent", "custom_domain": true }]` for a Custom Domain, or `routes: [{ "pattern": "proxyagent.rent/*", "zone_name": "proxyagent.rent" }]` for a Route. Run `npx wrangler deploy --dry-run --name proxy-agent` and confirm Wrangler reports no route change. A CI deploy from a config that omits the attachment can detach the live hostname.

- [ ] Audit production runtime secrets before the first clean-CI build. Compare `npx wrangler secret list --name proxy-agent` with the keys the code reads. Set any missing value with `npx wrangler secret put <NAME> --name proxy-agent`. The current manual build can fall back to `.env.production`; a clean CI checkout cannot.

- [ ] Confirm the production login page is prerendered. `.next/server/app/login.html` exists, and `src/app/login/page.tsx` reads `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, `GOOGLE_CLIENT_ID`, and `GITHUB_CLIENT_ID` during render. A clean-CI production build must receive those three public values or the deployed login page will hide the captcha and SSO buttons.

- [ ] Record the current production version. `npx wrangler deployments status --name proxy-agent --json`. Keep the version id for the rollback drill.

- [ ] Restrict local production env files. `chmod 600 .env.production .env.production.bak`. They contain live secrets and are intentionally gitignored.

## S0: Pin the Modal volume to the production environment

**Depends on:** Phase 0 Modal environment and secret.

**Files:** `scripts/modal/qwen38_strata.py`

**One change:** Let the app resolve `qwen38-gguf` from an explicit Modal environment, so a `staging` app can mount the `main` volume read-only.

**What to build**

- Read an optional `QWEN38_VOLUME_ENV` at module import time and pass it to `modal.Volume.from_name`:
  ```python
  VOLUME_ENV = os.environ.get("QWEN38_VOLUME_ENV") or None
  VOLUME_RO = modal.Volume.from_name(
      VOLUME_NAME, environment_name=VOLUME_ENV
  ).with_mount_options(read_only=True)
  ```
- With the variable unset, `environment_name=None` keeps today's behavior, so the production deploy is unchanged.
- Deploying to `staging` uses `QWEN38_VOLUME_ENV=main`. Without the pin, the staging app looks for `qwen38-gguf` in `staging` and fails at deploy or container start.
- Optional: the staging app inherits `scaledown_window=600`, so a single test keeps the GPU warm and billed for up to 10 minutes. If that cost matters, parameterize the window in the same change with a default of 600.

**Result:** The production app still resolves the volume with no new configuration. The staging app mounts the same read-only weights and serves from its own app, secret, and container.

**Verification**

- [ ] Unit: `python3 -m py_compile scripts/modal/qwen38_strata.py` passes.
- [ ] Live: `modal run --env main scripts/modal/qwen38_strata.py::smoke` prints timings and a completion with `QWEN38_VOLUME_ENV` unset. This proves the production path resolves the volume without a deploy.
- [ ] Live: `QWEN38_VOLUME_ENV=main modal deploy scripts/modal/qwen38_strata.py --env staging` succeeds, and `modal app list --env staging` lists `qwen38-flash-next-strata`.
- [ ] Live: `QWEN38_VOLUME_ENV=main modal run --env staging scripts/modal/qwen38_strata.py::smoke` prints timings and a completion. This is the proof the staging container can read the `main` volume.
- [ ] Perf: compare the smoke prefill and decode rates with the production measurements in `scripts/modal/README.md` (prefill 362 tok/s, decode 150 tok/s on 2026-12-01). Same GPU and volume should stay within 10 percent. A large drop means the volume or GPU resolution is wrong.

## S1: Staging Worker config and build guard

**Depends on:** S0, Phase 0 D1 id, domain, and Access.

**Files:** `wrangler.jsonc`, `package.json`, `.gitignore`, `scripts/staging/assert-clean-build-env.mjs`

**One change:** Define the staging environment and make a staging build fail when production env files are present.

**What to build**

- Add `env.staging` to `wrangler.jsonc`. The Worker name is derived as `proxy-agent-staging`.
  ```jsonc
  "env": {
    "staging": {
      "vars": {
        "BASE_URL": "https://staging.proxyagent.rent",
        "TURNSTILE_HOSTNAMES": "staging.proxyagent.rent",
        "LLAMA_MODEL_ID": "qwen38",
        "POD_WARMUP_TIMEOUT_SECONDS": "300"
      },
      "d1_databases": [
        {
          "binding": "DB",
          "database_name": "proxy-agent-db-staging",
          "database_id": "<staging-d1-id>"
        }
      ],
      "routes": [
        {
          "pattern": "staging.proxyagent.rent",
          "custom_domain": true
        }
      ],
      "workers_dev": false,
      "preview_urls": false,
      "observability": {
        "enabled": false,
        "logs": { "enabled": false, "destinations": [] },
        "traces": { "enabled": false, "destinations": [] }
      }
    }
  }
  ```
  Do not add `send_email`. It is a binding and is not inherited, so omitting it means staging has no `NOTIFY_OPS` and `mailer.ts` skips quietly. Do not add `BTCPAY_*` or `CRYPTAPI_WALLETS_*`.
  Wrangler prints a warning that `send_email` exists at the top level but not in `env.staging`. That warning is expected. Do not add an empty `send_email` list to silence it; the dry-run binding list must show no `NOTIFY_OPS`. A prototype of this exact block with the production `send_email` still present resolved staging to `DB`, `ASSETS`, and the four vars only, and exited 0.

- Add scripts:
  ```json
  "build:staging": "node scripts/staging/assert-clean-build-env.mjs && NODE_OPTIONS=--disable-warning=DEP0190 opennextjs-cloudflare build -e staging",
  "deploy:staging": "NODE_OPTIONS=--disable-warning=DEP0190 opennextjs-cloudflare deploy -e staging",
  "release:staging": "npm run build:staging && npm run deploy:staging"
  ```

- The guard checks four things. Any `.env`, `.env.local`, `.env.production`, `.env.production.local`, or `.env.*.local` in the project root fails the build. `BASE_URL` and `NEXT_PUBLIC_TURNSTILE_SITE_KEY` must be set in the environment. After the build, `next-env.mjs` must not contain `AUTH_SECRET`, `LLAMA_API_KEY`, `TURNSTILE_SECRET`, `GATEWAY_WEBHOOK_SECRET`, `BTCPAY_`, or `CRYPTAPI_WALLETS_`. It prints each failure with the reason and exits non-zero. Without it, a staging build from this working tree embeds production values into `.open-next/cloudflare/next-env.mjs`.

- Add `.dev.vars*` to `.gitignore`. The current `.dev.vars` pattern does not match `.dev.vars.staging`.
- To deploy staging from a developer machine, use a separate clean worktree or move `.env.production*` and `.env.local` outside the project root first. The guard is there because OpenNext copies those files into the Worker bundle.

- Set the staging Worker secrets after the first deploy:
  ```sh
  npx wrangler secret bulk /path/outside/repo/staging-secrets.env --env staging
  ```
  The file holds `AUTH_SECRET` (`openssl rand -hex 32`), `LLAMA_SERVER_URL` (staging Modal endpoint), `LLAMA_API_KEY` (staging Modal proxy token), and `TURNSTILE_SECRET` (staging widget secret). `LLAMA_MODEL_ID` and `POD_WARMUP_TIMEOUT_SECONDS` live in `vars`, above. Leave `GATEWAY_WEBHOOK_SECRET`, `BTCPAY_*`, and `CRYPTAPI_WALLETS_*` unset; with no coin configured, `/api/purchases` rejects the request before it needs them.
  Export the same staging `AUTH_SECRET` for the build step. Next may evaluate the Auth.js module during static generation, and a clean CI checkout has no `.env` file to supply it. The shell environment is not bundled into `next-env.mjs`; only `.env` file values are.

**Result:** `npm run build:staging` produces a staging bundle. `npx wrangler deploy --dry-run -e staging` validates the config without uploading. A build from a tree with production env files stops before it can embed them.

**Verification**

- [ ] Unit: `node scripts/staging/assert-clean-build-env.mjs` passes on a clean tree.
- [ ] Unit: create a dummy `.env.production`, run the guard, and confirm it exits 1 with a message naming the file. Remove the dummy.
- [ ] Unit: after a staging build, run `grep -E 'AUTH_SECRET|LLAMA_API_KEY|TURNSTILE_SECRET|GATEWAY_WEBHOOK_SECRET|BTCPAY_|CRYPTAPI_WALLETS_' .open-next/cloudflare/next-env.mjs` and confirm it finds nothing. Add this grep to the guard so a future build cannot skip it.
- [ ] Live: deploy once with `BASE_URL=https://staging.proxyagent.rent NEXT_PUBLIC_TURNSTILE_SITE_KEY=<staging sitekey> npm run release:staging`, set the staging secrets, and run the S1 checks.
  ```sh
  curl -s -o /dev/null -w '%{http_code}\n' https://staging.proxyagent.rent/
  curl -s -o /dev/null -w '%{http_code}\n' \
    -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
    -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
    https://staging.proxyagent.rent/
  ```
  Pass predicate: no headers returns 302 to `cloudflareaccess.com`. With the service token, `/` returns 200 and its canonical link points at `https://staging.proxyagent.rent`, not `https://proxyagent.rent`.
- [ ] Live: `npx wrangler deployments list --name proxy-agent --json` still shows the same production version id as Phase 0. The staging deploy did not touch production.
- [ ] Perf: build the same commit for staging and production locally and compare `.open-next/worker.js` sizes. Fail if the staging bundle is more than 5 percent larger, which would mean an env file or asset leaked into the build. Record both sizes in the PR.

## S2: CI deploy to staging

**Depends on:** S1, Phase 0 GitHub environment and service token.

**Files:** `.github/workflows/check.yml`, `scripts/staging/smoke.sh`

**One change:** After the existing `check` job passes on `main`, build and deploy the staging Worker, then run a read-only smoke.

**What to build**

- Add a `deploy-staging` job:
  ```yaml
  deploy-staging:
    needs: check
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    environment: staging
    permissions:
      contents: read
    concurrency:
      group: deploy-staging
      cancel-in-progress: false
  ```
- Steps: checkout, Node 24 with npm cache, `npm ci`, `npx next typegen`, `npm run build:staging` with `BASE_URL: ${{ vars.STAGING_BASE_URL }}`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY: ${{ vars.NEXT_PUBLIC_TURNSTILE_SITE_KEY }}`, and `AUTH_SECRET: ${{ secrets.STAGING_AUTH_SECRET }}`, then `npm run deploy:staging` with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, then `bash scripts/staging/smoke.sh` with:
  ```yaml
  env:
    BASE_URL: ${{ vars.STAGING_BASE_URL }}
    EXPECT_ACCESS: "1"
    CF_ACCESS_CLIENT_ID: ${{ secrets.CF_ACCESS_CLIENT_ID }}
    CF_ACCESS_CLIENT_SECRET: ${{ secrets.CF_ACCESS_CLIENT_SECRET }}
  ```
- The job does not rerun typecheck, lint, or tests. `needs: check` is the gate. It does rerun `npm ci` because jobs do not share a workspace.
- `concurrency` with `cancel-in-progress: false` queues a second merge instead of cancelling a deploy halfway through.

**Result:** Every merge to `main` deploys staging once and proves the deployed host answers through Access. Production stays untouched.

**Verification**

- [ ] Unit: `bash -n scripts/staging/smoke.sh` passes.
- [ ] Unit: the workflow YAML parses. GitHub validates it on the pull request; a dry run is not possible for a job trigger.
- [ ] Live: merge a no-op commit. The `check` job passes, `deploy-staging` starts, and the log names `proxy-agent-staging`. The smoke prints each check and exits 0. If `/api/health` is not part of this PR yet, run smoke with `EXPECT_HEALTH=0`; S3 flips it on.
- [ ] Live: `npx wrangler deployments list --name proxy-agent --json` shows no new production version for that merge.
- [ ] Perf: record the `deploy-staging` job wall clock as the baseline. A later change that makes it more than 20 percent slower needs a stated reason.

**Smoke content**

`scripts/staging/smoke.sh` is read-only. It must not create users, purchases, or chats. It takes `BASE_URL`, `EXPECT_ACCESS=1|0`, and `EXPECT_HEALTH=1|0`. S2 ships with `EXPECT_HEALTH=0`; S3 flips it to 1 when the route exists.

- Request `/` without Access headers, expect 302 with a `cloudflareaccess.com` location. Skip when `EXPECT_ACCESS=0`.
- Request `/` with the service token, expect 200. Skip the headers when `EXPECT_ACCESS=0`.
- Request `/login`, expect 200 and the environment's Turnstile sitekey in the HTML.
- Request `/api/me` with no app session, expect 401.
- Print a line per check and exit non-zero on the first failure.

## S3: Health route, synthetic seed, and runbook

**Depends on:** S2. The seed runs against the deployed staging Worker and its D1 binding.

**Files:** `src/app/api/health/route.ts`, `tests/health.test.ts`, `scripts/staging/seed.mjs`, `scripts/staging/seed.sh`, `scripts/staging/smoke.sh` (extend), `docs/runbooks/staging.md`

**One change:** Make staging repeatably testable with synthetic accounts and a health probe, without copying production rows.

**What to build**

- `GET /api/health` calls `getDb()` and runs `SELECT 1 FROM users LIMIT 1`. It returns `{ "ok": true }` when the query succeeds, including when the table is empty, and 503 when the table is missing or the query fails. It must not return versions, env names, or error details. Set `export const dynamic = "force-dynamic"`. The first request also runs the idempotent schema declaration on a fresh D1 database, which removes the need for a separate migration step.
- `scripts/staging/seed.mjs` prints SQL for two synthetic users, one chat, and two messages. It sets `users.balance_seconds` to a fixed seed amount and inserts one matching `credit_txns` row per user, so the audit row and the balance agree at the moment of seeding. It generates the password hash in the same `scrypt$N$salt$hash` format as `src/lib/users.ts`, using `N = 16384`, `r = 8`, `p = 1`, and a 64 byte hash. IDs are fixed strings such as `usr_staging_alice` and `chat_staging_alice_1`. Statements run in foreign-key order: users, chats, messages, credit_txns. Users, chats, and credit ledger rows use `INSERT ... ON CONFLICT(id) DO UPDATE` so a rerun resets the seeded password, email, title, balance, and seed credit. Messages use `INSERT OR IGNORE` with fixed IDs. The script takes `SEED_PASSWORD` from the environment and never writes it to the repository.
- `scripts/staging/seed.sh` writes the SQL to a `mktemp` file, applies it, and removes the file in a trap. Before writing, it asserts the target:
  ```sh
  npx wrangler d1 info proxy-agent-db-staging --json | jq -e '.name == "proxy-agent-db-staging"'
  npx wrangler d1 execute DB --remote --env staging --file "$tmp"
  ```
  The info check names the staging database, and `--env staging` resolves the `DB` binding from the staging config. Together they guard against a missing environment writing to production.
- `docs/runbooks/staging.md` covers the staging URL, Access, seeded accounts, how to reset the seed, how to read logs with `npx wrangler tail proxy-agent-staging`, how to rotate each secret, and the rule that production data is not copied.
- Extend `scripts/staging/smoke.sh` with `GET /api/health` expecting 200 and `{"ok":true}`.

**Result:** A fresh staging database becomes usable with one health request and one seed command. Rerunning the seed converges instead of duplicating rows. A developer can log in to staging and send a chat message with seeded credits.

**Verification**

- [ ] Unit: `tests/health.test.ts` calls the route and asserts 200 and `{ ok: true }`. Mutation check: point the query at a missing table and confirm the test goes red.
- [ ] Unit: `node --check scripts/staging/seed.mjs` and `bash -n scripts/staging/seed.sh` pass.
- [ ] Live: deploy S3, call `/api/health`, apply the seed twice, and run this query. The seeded counts must not change between runs, and each seeded balance must equal its one seed credit.
  ```sh
  npx wrangler d1 execute DB --remote --env staging --command \
    "SELECT (SELECT COUNT(*) FROM users WHERE id LIKE 'usr_staging_%') AS users, (SELECT COUNT(*) FROM chats WHERE id LIKE 'chat_staging_%') AS chats, (SELECT COUNT(*) FROM messages WHERE id LIKE 'msg_staging_%') AS messages;"
  ```
  The seed uses `chat_staging_alice_1` and message ids `msg_staging_alice_1` and `msg_staging_alice_2`, so the prefixes match the query.
- [ ] Live: log in to staging with a seeded account through Access, send one chat message, and observe a token stream and a balance debit. Confirm the production D1 user count is unchanged.
- [ ] Perf: prime `/api/health` once, then send 20 requests from the CI runner. Pass if the warm p50 is under 200 ms and each response body is `{"ok":true}`. The route runs one indexed-free `LIMIT 1` query; a slower result means the Worker is cold or D1 is unhealthy.

**Data and asset policy**

- **Schema:** `SCHEMA` and the compatibility pass in `src/lib/db.ts` are idempotent and run on first use. Staging and production converge from the same code. There is no separate migration file to drift.
- **Seed data:** synthetic only. No production email, password hash, chat, or ledger row enters staging by default.
- **Production snapshot, exception path:** export with `npx wrangler d1 export proxy-agent-db --remote --output /tmp/prod.sql`, scrub the SQL file, then import the scrubbed file into a clean staging database. Do not import first and scrub after; the staging Worker would serve real rows during the window. Clear the staging tables before import, or create a fresh staging database and repoint the binding. D1 export blocks other database requests, so run it off-peak. Time Travel restores in place and cannot fork, so it is not a copy mechanism. Never run a Time Travel restore on production to populate staging.
- **Static assets:** built per commit and uploaded with each Worker. Each environment serves its own build. Nothing to sync.
- **User assets:** avatars are data URLs in `users.avatar`; OAuth pictures are URLs in `linked_accounts.provider_picture`. Both travel with a database copy. The synthetic seed has none. There is no R2 bucket or upload directory today.
- **Model weights:** the `qwen38-gguf` volume is shared read-only from the `main` Modal environment. It is model data, not application state.

## S4: Production promotion and rollback

**Depends on:** S2, S3, and the Phase 0 production audit.

**Files:** `.github/workflows/deploy-production.yml`, `docs/runbooks/release.md`

**One change:** Production deploys only from a manual dispatch of a chosen commit, after the staging run for that commit is green, with a recorded rollback target.

**What to build**

- `workflow_dispatch` inputs: `ref` (default `main`), `dry_run` (default `true`), and `rollback_version` (optional).
- `environment: production` with required reviewers. `permissions: contents: read`. `concurrency: { group: deploy-production, cancel-in-progress: false }`.
- A `deploy` job with `if: inputs.rollback_version == ''`. Its first step fails when `wrangler.jsonc` does not attach `proxyagent.rent` at the top level, for example `grep -q 'proxyagent.rent' wrangler.jsonc`. A missing route means the deploy could detach the live hostname. It checks out the exact input ref, runs `npm ci`, `npx next typegen`, `npm run typecheck`, `npm run lint`, and `npm test`, then `npm run build:worker` with `BASE_URL=https://proxyagent.rent`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, `GOOGLE_CLIENT_ID`, `GITHUB_CLIENT_ID`, and `AUTH_SECRET` from the production environment secrets. It prints `npx wrangler deployments list --name proxy-agent --json` before deploying. If `dry_run` is true, it stops after `npx wrangler deploy --dry-run`. Otherwise it runs `npx opennextjs-cloudflare deploy` and then the read-only production smoke.
- A `rollback` job with `if: inputs.rollback_version != ''`. It runs `npx wrangler rollback "$ROLLBACK_VERSION" --name proxy-agent -m "manual rollback from workflow"` and then the read-only production smoke.
- Production smoke is read-only: `/` returns 200 with the production canonical, `/login` returns 200 with the production sitekey and the expected SSO buttons, `/api/me` returns 401, and `/api/health` returns 200. No signup, purchase, or chat.
- `docs/runbooks/release.md` records the order: merge, wait for staging, verify the user flow on staging, dispatch production with the same SHA, watch logs and alerts for 15 minutes, roll back by version id if needed, then revert the bad commit on `main`.

**Result:** A production release is a reviewed action against a known commit, with a previous version id in the log and a one-command rollback. The staging run is the evidence that the commit works.

**Verification**

- [ ] Unit: `npx wrangler deploy --dry-run` succeeds on the production build. The workflow YAML is validated by GitHub on the pull request.
- [ ] Live: run the workflow with `dry_run: true` against `main`. It builds, prints the current production version, and does not upload.
- [ ] Live: the first real production release after merge. The checklist stays open until that release, because a dry run cannot prove the deploy path. After it, confirm `https://proxyagent.rent/` still resolves and the login page still shows the captcha and SSO buttons.
- [ ] Live: after the first release, run the rollback job against the previous version id in a maintenance window, confirm the site serves the previous version, then redeploy the new version. This proves the rollback lever before an incident.
- [ ] Perf: no runtime code path changes in this PR. The production build must pass the same smoke and the staging run must be green. No new latency number is claimed.

**Promotion sequence**

1. Merge the change to `main`. `check` passes and `deploy-staging` deploys the merge commit.
2. Open staging through Access and run the changed flow. For a billing change, use a seeded account and a known balance. For a payment change, remember that staging has no rails; payment code is covered by unit tests.
3. Dispatch `deploy-production` with `ref` set to the merge commit SHA and `dry_run: false`. The environment reviewer approves.
4. The workflow runs the checks again on that SHA, prints the previous version id, builds, deploys, and smokes.
5. Watch `npx wrangler tail proxy-agent` and the alert channel for 15 minutes. If the error rate or a user-facing check fails, run the rollback job with the printed version id, then revert the commit.

**Rollback limits**

- Worker rollback does not revert D1 writes or secret changes. The schema is additive and the old code ignores new columns, so a code rollback after an additive change is safe. A destructive schema change needs expand and contract across two releases, never a rollback.
- A rollback restores the previous code but leaves the bad commit on `main`. Revert it before the next deploy or the next release reintroduces the fault.
- Secrets set with `wrangler secret put` deploy immediately. Rotate a bad secret by setting the previous value, not by rolling back code.
- `wrangler rollback` needs a version id from `wrangler deployments list`. The production workflow prints it before every deploy.

## Access control summary

- Cloudflare Access is the outer gate on `staging.proxyagent.rent`. Humans use the `staging-team` policy. CI uses a service token under a **Service Auth** policy.
- `workers_dev: false` and `preview_urls: false` prevent a `*.workers.dev` or version URL from bypassing Access.
- App auth stays on. Staging has its own `AUTH_SECRET`, so a copied production session token cannot validate on staging. Cookies are host-scoped, and the separate secret makes that true even if a cookie is moved by hand.
- Staging has its own Turnstile widget and `TURNSTILE_SECRET`. `TURNSTILE_HOSTNAMES` names only `staging.proxyagent.rent`.
- Staging has its own Modal environment and key. It cannot call the production inference app with the production token.
- Staging has no payment wallets, no BTCPay store, and no `NOTIFY_OPS` email binding. A staging test cannot create a real invoice or send a real receipt.
- The staging and production GitHub environments have separate secrets and protection rules. Both live in one Cloudflare account. A Cloudflare API token with Workers Scripts:Edit can usually edit every Worker in the account, and Wrangler does not filter by Worker name. Unless the token is scoped to the account's staging resources by a mechanism Cloudflare provides, treat the staging token as a production credential and keep its workflow environment protected as well. The alternative is a second Cloudflare account with a delegated staging subdomain. That is a larger change and is not part of this plan.

## Residual risks

- **Shared Modal workspace GPU quota.** The staging app is separate, but it draws from the same workspace and GPU type. A staging load test can occupy the GPU and delay a production cold start. Do not load-test the real model. For load tests, point staging at a small OpenAI-compatible stub, or move staging to a separate Modal workspace.
- **Shared Cloudflare account token.** See the access control summary. The staging token should be the narrowest token Cloudflare allows. If it cannot be limited to `proxy-agent-staging`, treat it as a production credential and protect the staging workflow environment accordingly.
- **Shared zone.** Both hosts are in `proxyagent.rent`. A DNS, certificate, or zone-level WAF change can affect both. Zone-level changes are outside this plan and need their own review.
- **Shared GPU cost.** The staging Modal app has its own container, but the GPU bill lands in the same workspace. Set a budget alert and keep the staging `scaledown_window` short if idle cost matters.
- **Staging data is not production data.** A bug that depends on real message volume, real ledger history, or a specific customer row will not reproduce from the synthetic seed.

## What stays unproven

- Staging does not exercise real payment settlement. CryptAPI and BTCPay are disabled. Their code is covered by unit tests, not by a live staging purchase.
- Staging does not mirror production data. A production-data bug needs a scrubbed snapshot, handled case by case.
- The production workflow's live path is unproven until the first release. Only the dry run is proven before that.
- The rollback lever is unproven until the post-release drill.
- Cloudflare Access is verified for the service token and an unauthenticated client. Each team member's IdP login is verified once during Phase 0, not on every deploy.
- The residual risk of a shared Cloudflare account and shared Modal GPU quota remains unless staging moves to separate accounts.
