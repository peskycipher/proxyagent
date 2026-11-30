# proxy-agent

Metered, uncensored LLM chat service. Next.js App Router + SQLite + CryptAPI crypto payments, proxying to a llama.cpp `llama-server` served by Modal (`qwen38`, scale-to-zero on Modal's side).

## How it works

- **Auth**: email+password (scrypt), Auth.js (next-auth v5) JWT sessions. `/chat` and `/portal` require login.
- **Billing**: prepaid time-credit balance in seconds. Every chat request debits actual wall-clock model time (min 1s), atomically, with an append-only audit ledger. Per-user lock — no parallel streams on one account.
- **Pricing**: $6.13/h (Modal H200 $4.54/h + 35% margin; see `src/lib/pricing.ts`). Blocks: 1h $6.13 · 3h $18.39 · 6h $36.78 · 12h $73.56 · 24h $139.76 (−5%) · 72h $397.22 (−10%) · 120h $625.26 (−15%). Time is the only thing sold.
- **Payments**: CryptAPI hosted gateway. `POST /api/purchases` creates a pending purchase + payment address; the signed webhook at `/api/webhooks/gateway/<GATEWAY_WEBHOOK_SECRET>` confirms and credits. Underpayments (vs block price, 2% tolerance) are marked `underpaid` and not credited.
- **Profile & accounts**: avatar (uploaded picture, or the linked Google/GitHub account's photo as fallback), optional public username, and linked OAuth accounts (verified-email gated; link/unlink from profile settings). Light/dark theme, persisted.
- **Backend**: Modal is the only inference backend. Its app scales to zero itself, so there is no instance lifecycle to run; the app polls llama-server `/health` before the first token.
- **Security**: the model URL, API key, and gateway secret are server-side only; webhook RSA-SHA256 signature verified; credits never float (integer seconds); balance can never go negative (transactional debit).

## Setup

```bash
npm install
cp .env.example .env   # fill in values
npm run dev            # http://localhost:3000
npm test               # unit tests
```

Required env: `AUTH_SECRET` (openssl rand -hex 32), `LLAMA_SERVER_URL` (the Modal app endpoint), `LLAMA_API_KEY`, `LLAMA_MODEL_ID`, `GATEWAY_WEBHOOK_SECRET`, `BASE_URL`, `CRYPTAPI_WALLETS_<COIN>` per accepted coin (`COIN` id is the lowercase env suffix; network-qualified coins like `CRYPTAPI_WALLETS_TRC20_USDT` map to CryptAPI ticker `trc20/usdt`, and the address must be on that network).

Captcha (Turnstile, opt-in — the login/signup captcha renders only when these are set):
`NEXT_PUBLIC_TURNSTILE_SITE_KEY` (build-time, public), `TURNSTILE_SECRET` (Worker secret via `wrangler secret put TURNSTILE_SECRET`), and `TURNSTILE_HOSTNAMES` (comma-separated frontend hostnames this deployment serves — production value must not include `localhost`/`127.0.0.1`).

## Webhook testing locally

CryptAPI must be able to reach your dev machine: run behind a tunnel (e.g. `cloudflared tunnel --url http://localhost:3000`) and set `BASE_URL` to the tunnel URL.

## API

| Route | Auth | Purpose |
|---|---|---|
| `POST /api/auth/signup` | – | create account |
| `GET /api/me` | ✓ | balance |
| `POST /api/purchases` | ✓ | create charge `{hours, coin}` |
| `GET /api/purchases/:id` | ✓ | purchase status |
| `GET /api/webhooks/gateway/:secret` | signature | CryptAPI callback (responds `*ok*`) |
| `POST /api/chat` | ✓ | SSE stream `{chatId?, message}`; events: `status`, `chat_meta`, `token`, `done`, `error` |
| `GET /api/chats`, `GET /api/chats/:id` | ✓ | chat history |
# proxyagent

