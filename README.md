# proxy-agent

Metered, uncensored LLM chat service. Next.js App Router + SQLite + CryptAPI crypto payments, proxying to a llama.cpp `llama-server` served by Modal (`qwen38`, scale-to-zero on Modal's side).

## How it works

- **Auth**: email+password (scrypt), Auth.js (next-auth v5) JWT sessions. `/chat` and `/portal` require login.
- **Billing**: prepaid time-credit balance in seconds. Every chat request debits actual wall-clock model time (min 1s), atomically, with an append-only audit ledger. Per-user lock — no parallel streams on one account.
- **Pricing**: $6.36/h (Modal H200 $4.54/h + 40% margin; see `src/lib/pricing.ts`). Blocks: 1h $6.36 · 3h $19.08 · 6h $38.16 · 12h $76.32 · 24h $145.01 (−5%) · 72h $412.13 (−10%) · 120h $648.72 (−15%).
- **Payments**: CryptAPI hosted gateway. `POST /api/purchases` creates a pending purchase + payment address; the signed webhook at `/api/webhooks/gateway/<GATEWAY_WEBHOOK_SECRET>` confirms and credits. Underpayments (vs block price, 2% tolerance) are marked `underpaid` and not credited.
- **Profile & accounts**: avatar (uploaded picture, or the linked Google/GitHub account's photo as fallback), optional public username, and linked OAuth accounts (verified-email gated; link/unlink from profile settings). Light/dark theme, persisted.
- **Providers**: one lifecycle provider, vast.ai (shared instance plus the per-user dedicated rentals). RunPod was removed. Modal serves the shared model and has no pod to start, so `MODEL_PROVIDER=modal` only polls `/health`.
- **Dedicated GPUs (per-user vast.ai rentals)**: models are offered from a registry the admin manages at `/admin` (add any Hugging Face repo; an analyzer reads its README and captures quant, context, sampler weights to size the GPU search). The portal and the chat's "My GPU" modal share one flow: clusters able to run the model are derived from the captured parameters (`clustersForModel`), priced from the **live** vast.ai offer market (`liveRateCents` — the displayed price is the charged price), and sold as **per-GPU credit packs** (`purchases.cluster_id` → `gpu_balances` on webhook confirm). Starting a rental picks the best rentable offer (`POST /api/v0/bundles/` → `PUT /api/v0/asks/{id}/`, offer results cached 60s per isolate) and deploys the picked model's own repo via a parameterized Strata onstart script + per-instance API key. A per-user `UserPodController` DO alarms every 30s: debits `gpu_balances` for wall-clock uptime and destroys the instance on idle timeout or zero balance (destroy-immediately — next start re-rents and re-downloads). While a rental runs, chat and `/llama-ui` stream to the user's own endpoint (uptime billing replaces stream/page-open debits). Admin-added repos are served with their own name; the Strata setup flags are verified for the DavidAU Qwen3.8 IQ3_S family only. Requires `VAST_API_KEY`.
- **Admin**: `users.account_type` (`standard` default; the operator account is `admin`). `/admin` lists/edits/removes offered models and adds new ones by Hugging Face repo; admin APIs guard on the DB role (`requireAdmin`), so role changes need no re-login.
- **Security**: pod URL, Runpod key and gateway secret are server-side only; webhook RSA-SHA256 signature verified; credits never float (integer seconds); balance can never go negative (transactional debit).

## Setup

```bash
npm install
cp .env.example .env   # fill in values
npm run dev            # http://localhost:3000
npm test               # unit tests
```

Required env: `AUTH_SECRET` (openssl rand -hex 32), `MODEL_PROVIDER` (`modal` | `direct` | `runpod`), `LLAMA_SERVER_URL`, `LLAMA_API_KEY`, `LLAMA_MODEL_ID`, `GATEWAY_WEBHOOK_SECRET`, `BASE_URL`, `CRYPTAPI_WALLETS_<COIN>` per accepted coin (`COIN` id is the lowercase env suffix; network-qualified coins like `CRYPTAPI_WALLETS_TRC20_USDT` map to CryptAPI ticker `trc20/usdt`, and the address must be on that network).

Captcha (Turnstile, opt-in — the login/signup captcha renders only when these are set):
`NEXT_PUBLIC_TURNSTILE_SITE_KEY` (build-time, public), `TURNSTILE_SECRET` (Worker secret via `wrangler secret put TURNSTILE_SECRET`), and `TURNSTILE_HOSTNAMES` (comma-separated frontend hostnames this deployment serves — production value must not include `localhost`/`127.0.0.1`).

## Webhook testing locally

CryptAPI must be able to reach your dev machine: run behind a tunnel (e.g. `cloudflared tunnel --url http://localhost:3000`) and set `BASE_URL` to the tunnel URL.

## API

| Route | Auth | Purpose |
|---|---|---|
| `POST /api/auth/signup` | – | create account |
| `GET /api/me` | ✓ | balance |
| `POST /api/purchases` | ✓ | create charge `{hours, coin, clusterId?}` (`clusterId` = per-GPU pack) |
| `GET /api/purchases/:id` | ✓ | purchase status |
| `GET /api/webhooks/gateway/:secret` | signature | CryptAPI callback (responds `*ok*`) |
| `POST /api/chat` | ✓ | SSE stream `{chatId?, message}`; events: `status`, `chat_meta`, `token`, `done`, `error` |
| `GET /api/chats`, `GET /api/chats/:id` | ✓ | chat history |
| `GET /api/gpu/clusters?model=` | ✓ | clusters able to run an offered model, at live vast.ai prices |
| `GET /api/gpu/options` | ✓ | My-GPU modal payload: offered models, filtered clusters, live prices, balances, rental state |
| `POST /api/gpu/start` | ✓ | rent a dedicated instance `{clusterId, modelId?}` (needs paid time for it) |
| `GET /api/gpu/status` | ✓ | reconcile rental: state, endpoint, uptime billing, idle/zero destroy |
| `POST /api/gpu/stop` | ✓ | destroy the rental now (unspent pack time stays banked) |
| `GET/POST /api/admin/models` | admin | list / add offered models (`{name, hfRepo, config?}`) |
| `PATCH/DELETE /api/admin/models/:id` | admin | edit / remove an added model (built-in is fixed) |
| `POST /api/admin/analyze` | admin | analyze a Hugging Face repo: serve config + GPU recommendations |# proxyagent

