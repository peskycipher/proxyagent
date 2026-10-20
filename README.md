# proxy-agent

Metered, uncensored LLM chat service. Next.js App Router + SQLite + CryptAPI crypto payments, proxying to a llama.cpp `llama-server` on a Runpod pod (started on demand, auto-stopped after idle).

## How it works

- **Auth**: email+password (scrypt), Auth.js (next-auth v5) JWT sessions. `/chat` and `/portal` require login.
- **Billing**: prepaid time-credit balance in seconds. Every chat request debits actual wall-clock model time (min 1s), atomically, with an append-only audit ledger. Per-user lock — no parallel streams on one account.
- **Pricing**: $1.59/h (3 × Runpod $0.53/h). Tiers: 12h $19.08 · 24h $36.25 (−5%) · 72h $103.03 (−10%) · 120h $162.18 (−15%).
- **Payments**: CryptAPI hosted gateway. `POST /api/purchases` creates a pending purchase + payment address; the signed webhook at `/api/webhooks/gateway/<GATEWAY_WEBHOOK_SECRET>` confirms and credits. Underpayments (vs block price, 2% tolerance) are marked `underpaid` and not credited.
- **Profile & accounts**: avatar (uploaded picture, or the linked Google/GitHub account's photo as fallback), optional public username, and linked OAuth accounts (verified-email gated; link/unlink from profile settings). Light/dark theme, persisted.
- **Pod automation**: first chat request ensures the pod is running (`POST /v2/pods/{id}/action` start) and polls `llama-server /health`; an idle stopper halts the pod after `POD_IDLE_TIMEOUT_SECONDS` (default 10 min).
- **Dedicated GPUs (per-user vast.ai rentals)**: the chat's "My GPU" modal lists the model and the recommended GPU clusters (the `vast.sh` recommendation table, `lib/gpu/catalog.ts`), sells **per-GPU credit packs** at that cluster's instance $/h (same block sizes/discounts as shared tiers; `purchases.cluster_id` → `gpu_balances` on webhook confirm), and rents a personal vast.ai instance under the platform key — the Worker port of vast.sh's flow (`lib/gpu/provision.ts`: `POST /api/v0/bundles/` offer search → `PUT /api/v0/asks/{id}/` create with the Strata onstart script + per-instance API key). A per-user `UserPodController` DO alarms every 30s: it debits `gpu_balances` for wall-clock uptime and destroys the instance on idle timeout or zero balance (destroy-immediately policy — next start re-rents and re-downloads weights). While a rental runs, chat streams to the user's own endpoint (its uptime billing replaces stream/page-open debits; page-open presence only advances the shared clock unpaid). Requires `VAST_API_KEY`.
- **Security**: pod URL, Runpod key and gateway secret are server-side only; webhook RSA-SHA256 signature verified; credits never float (integer seconds); balance can never go negative (transactional debit).

## Setup

```bash
npm install
cp .env.example .env   # fill in values
npm run dev            # http://localhost:3000
npm test               # unit tests
```

Required env: `AUTH_SECRET` (openssl rand -hex 32), `RUNPOD_API_KEY`, `RUNPOD_POD_ID`, `LLAMA_SERVER_URL`, `GATEWAY_WEBHOOK_SECRET`, `BASE_URL`, `CRYPTAPI_WALLETS_<COIN>` per accepted coin (`COIN` id is the lowercase env suffix; network-qualified coins like `CRYPTAPI_WALLETS_TRC20_USDT` map to CryptAPI ticker `trc20/usdt`, and the address must be on that network).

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
| `GET /api/gpu/options` | ✓ | models, recommended GPU clusters + pack prices, balances, rental status |
| `POST /api/gpu/start` | ✓ | rent a dedicated instance `{clusterId}` (needs paid time for it) |
| `GET /api/gpu/status` | ✓ | reconcile rental: state, endpoint, uptime billing, idle/zero destroy |
| `POST /api/gpu/stop` | ✓ | destroy the rental now (unspent pack time stays banked) |# proxyagent
