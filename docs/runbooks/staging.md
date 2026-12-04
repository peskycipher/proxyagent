# Staging

`https://staging.proxyagent.rent` — a separate Worker, database, and model
environment that mirrors production's shape without its data or money.

| Thing | Staging | Production |
| --- | --- | --- |
| Worker | `proxy-agent-staging` | `proxy-agent` |
| Config | `env.staging` in `wrangler.jsonc` | top level of `wrangler.jsonc` |
| Database | `proxy-agent-db-staging` | `proxy-agent-db` |
| Modal | environment `staging`, app `qwen38-flash-next-strata` | environment `main` |
| Payment rails | none | CryptAPI + BTCPay |
| Email | none (`NOTIFY_OPS` is not inherited) | `payments@proxyagent.rent` |

## Access

Cloudflare Access is the outer gate. `workers_dev` and `preview_urls` are off,
so there is no alternate hostname around it.

| Policy | Decision | Who |
| --- | --- | --- |
| `staging-team` | allow | `loki@proxyagent.rent`, `peskycipher@gmail.com` (one-time PIN) |
| `staging-ci` | non_identity | any valid service token |

A staging request without credentials answers `302` to
`cloudflareaccess.com`. If it answers `200`, the gate is missing; stop and fix
that before putting any data in.

CI authenticates as the service token `staging-ci`, whose id and secret live in
the `staging` GitHub environment as `CF_ACCESS_CLIENT_ID` and
`CF_ACCESS_CLIENT_SECRET`. `smoke.sh` uses them to prove that a machine gets
through the gate and that `/api/me` still refuses an unsigned app session. If
the token is ever missing, the smoke still proves the gate and says plainly
that the signed-in checks did not run; it does not fail a deploy over it.

The token is an Access credential, not an app credential: it passes the edge
gate and nothing more. Rotate it in Zero Trust, Access, Service Auth, then update
both secrets.

## Seeded accounts

Synthetic only, never production rows.

| Email | Password | Balance |
| --- | --- | --- |
| `alice@staging.invalid` | `staging-alice-pw` | 3600 s |
| `bob@staging.invalid` | `staging-bob-pw` | 3600 s |

Apply or reset the seed:

```sh
bash scripts/staging/seed.sh
```

It prints SQL, checks the database name, and applies through `--env staging`, so
the production binding cannot be reached by a missing flag. Rerunning converges:
users, chats, and ledger rows update in place; messages insert or ignore. Each
seeded balance has one matching `credit_txns` row, so the audit trail agrees
with the balance.

## Smoke

```sh
BASE_URL=https://staging.proxyagent.rent EXPECT_ACCESS=0 bash scripts/staging/smoke.sh
```

`EXPECT_ACCESS=1` requires `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`
and asserts the gate redirects unsigned requests. The script is read-only: `/`,
`/login`, `/api/me`, `/api/health`.

## Logs

```sh
npx wrangler tail proxy-agent-staging
```

Staging has observability disabled in `wrangler.jsonc`, so logs exist only while
a tail is attached. That is deliberate: staging traffic is test traffic and does
not need to be retained.

## Secrets

| Secret | What it is |
| --- | --- |
| `AUTH_SECRET` | its own random value; a production session token cannot validate here |
| `LLAMA_SERVER_URL` | the staging Modal endpoint |
| `LLAMA_API_KEY` | the staging workspace proxy token, scoped to the `staging` environment |
| `TURNSTILE_SECRET` | the staging widget's secret |

Rotate with `npx wrangler secret put <NAME> --name proxy-agent-staging`. The
staging widget is a separate Turnstile widget with hostname
`staging.proxyagent.rent`; never reuse production's.

## Building

Always `npm run build:staging`. It refuses to build from a tree containing
`.env*` files, because OpenNext copies them into the Worker bundle, and it
refuses a bundle that contains a secret name afterwards. CI builds from a clean
checkout, which is why this is safe there and not on a developer machine with a
populated `.env.production`.

If you must build locally, move `.env*` files out of the repository root first.

## What staging does not prove

Real payment settlement (both rails are off), production data volume, and the
production promotion workflow's live path. Payment code is covered by unit
tests; a staging purchase cannot create an invoice or move funds.
