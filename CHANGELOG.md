# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Removed

- **Vast.ai rentals and the entire dedicated-GPU product**: the portal's model/cluster selector and live-offer table, the chat's "My GPU" modal, `GET /api/gpu/options`, `/api/gpu/clusters`, `/api/gpu/start|status|stop`, the vast.ai notification webhook, `/api/admin/vast/deposits`, the admin model registry and analyzer (`/admin`, `/api/admin/*`), per-GPU packs (`purchases.cluster_id` → `gpu_balances`), the rental lifecycle and its `UserPodController`/`PodController` Durable Objects, auto-rent on purchase confirmation, the pod-image and SSH-guard scripts, and the backend webhook pill. Time credits are the only purchasable product now, and every code path that offered a GPU choice is gone rather than hidden.
- **Provider switching and every non-Modal backend**: `MODEL_PROVIDER`, the vast.ai REST client, the pod lifecycle (start/stop/idle-stop), and the RunPod client and its `MODEL_PROVIDER=runpod` branch. Modal is the only remaining backend. A deployment that still sets `MODEL_PROVIDER`, `VAST_*`, or `RUNPOD_*` secrets can delete them; nothing reads them.

### Added

- **XMR payments through BTCPay Server**: the pay-server stack (BTCPay + the Monero plugin, `CHAINS=xmr`) is a second payment rail. `POST /api/purchases` with `coin=xmr` creates an invoice, reads the invoice's XMR payment method, and returns the address and exact amount to the existing payment panel. `POST /api/webhooks/btcpay` verifies the HMAC `BTCPay-Sig` and credits once through the idempotent confirm; a lost webhook is reconciled by polling the invoice status. XMR joins the coin picker only when the rail is fully configured, so no deployment offers a dead rail. Every other coin still settles through CryptAPI.
- **BTCPay anonymity contract** (ADR-0004). The rail is relay-only: `BTCPAY_URL` must be an https relay URL with a separate `BTCPAY_RELAY_TOKEN`, and an onion, an `http://` URL, or a missing relay token each hide XMR rather than degrade to a direct hop. Every request URL, including a retry target, must be on the approved relay origin before it is fetched, so Modal's cold-start `303` retry works while a redirect to any other origin is refused. `BtcpayInvoice` no longer carries BTCPay's `checkoutLink` (BTCPay builds it from its own external URL, which can be the onion), and upstream error detail is redacted by onion shape before it can reach a log or the alert webhook. Both relays stop writing the onion to their logs and drop `Onion-Location` and any onion-bearing response header; `tests/relay-conformance.test.ts` holds the two scrubbers equal.

### Changed

- **Pricing: $4.10/h** (Modal RTX-PRO-6000 $3.03/h + **35%** margin). The serving GPU changed from the H200 to the RTX-PRO-6000 because Strata, the engine that serves this pack at interactive speed, ships kernels for sm_120 only. Tier discounts still step 5 points per block: 0% on 1h through 30% on 120h. Blocks: 1h $4.10 · 3h $11.69 (−5%) · 6h $22.14 (−10%) · 12h $41.82 (−15%) · 24h $78.72 (−20%) · 72h $221.40 (−25%) · 120h $344.40 (−30%).
- **Serving engine: Strata instead of llama.cpp** (`scripts/modal/qwen38_strata.py`). Same GGUF and Volume, no conversion. Measured on 2026-12-01: llama.cpp b12868 on H200 gave 0.40 tok/s prefill and 0.96 tok/s decode; Strata 0.2.23 on RTX-PRO-6000 gives 362 tok/s prefill and 150 tok/s decode. llama.cpp's cost is the per-token gather from the model's 27.4 GB `per_layer_token_embd` table; keeping that table GPU-resident did not help. The Worker contract is unchanged (`LLAMA_SERVER_URL`, `LLAMA_API_KEY`, `LLAMA_MODEL_ID=qwen38`), but `LLAMA_API_KEY` now carries the Modal proxy token, because the app requires proxy auth and Strata uses the same value as its own key.
- **Modal is the only inference backend**: `src/lib/inference.ts` polls `LLAMA_SERVER_URL/health` and calls `/v1/chat/completions`. The endpoint, `LLAMA_MODEL_ID=qwen38`, and the app key in `LLAMA_API_KEY` are the whole configuration. There is no pod to start or stop, and the former vast tunnel (`llama.proxyagent.rent`) is retired.
- **Billing basis is model time only** (ADR-0001). The page-open "parking meter" is removed: an open `/chat` tab, warmup before the upstream request, and idle time are never billed. Both stream routes now start one billing clock at the accepted upstream response, so neither is a cheaper path. `/api/chat-presence` remains as a non-billing session/balance heartbeat. `users.open_billed_at` is retired (kept in the declaration, read by nothing).
- **Settlement is one module** (`src/lib/settlement.ts`, ADR-0002). Both payment rails and reconciliation call `settle`; `confirmPurchase` is gone. A purchase settled by reconciliation now sends the same ops receipt and telemetry as a webhook settlement, and underpaid purchases alert without a receipt. `purchase.credited` uses one field vocabulary (`app.purchase.seconds`, `app.purchase.usd_cents`, `app.purchase.rail`); the BTCPay path previously emitted `app.purchase.secs` and no amount. New `purchases.settlement_ref` stores the rail's settlement proof separately from `gateway_ref`, which keeps the rail's charge id so reconciliation can still poll a settled invoice.
- **Both relay editions run one gate, held equal by a conformance table** (`tests/relay-conformance.test.ts`, ADR-0003). The Node relay's admission rules moved into an exported `admit` function with the Worker's precedence, the same table now runs against both, and the Node relay's v3 onion check matches the Worker's. `Authorization: Bearer` was dropped from the Node relay: `x-relay-token` is the only credential on both, matching what every caller already sends.
- **Ledger and schema are single-balance**: `credit_txns` moves `users.balance_seconds` for everything; the `gpu_balances`, `user_pods`, `gpu_start_leases`, `offered_models`, and `app_seeds` tables, plus the `cluster_id`/`model_id`/`autorent` purchase columns and `users.account_type`, are no longer declared or created.
- **Previous model backend: `https://llama.proxyagent.rent`** (Cloudflare Tunnel in front of a vast.ai instance serving Qwen3.8 27B on 2x5090). That deployment is retired and its code is gone.
- Thinking visibility: Modal serves Qwen3 with thinking enabled (`--reasoning-effort xhigh`), so replies open with minutes of `reasoning_content` deltas before the first visible token. `/api/chat` shows a "model is thinking" status line once reasoning starts and clears it ("ready") when visible content resumes. Reasoning deltas are never persisted into assistant messages.
- Chat sidebar: Portal/Sign-out moved into buttons; portal `Chat` button is blue when credits remain (>1s) and light grey + disabled at ≤1s.
- `src/app/chat/chat-client.tsx` split into focused components (`MessageList`, `Composer`, `ProfilePanel`, `ProfileSettingsModal`, plus shared `src/components/chat/types.ts`); its inline styles moved to CSS classes.
- Shared helpers: `requireUser()`/`unauthorized()` route guards (all API routes), `jsonSafe()` defensive JSON parsing.
- `linked_accounts` now also stores the provider picture (`provider_picture`) with a self-healing backfill, and the deprecated `React.FormEvent` uses were migrated to `SubmitEvent`.

- **Portal**
  - Display-currency selector (USD/EUR/GBP/CAD/JPY/AUD/CHF/CNY/INR) above the tier grid; tier prices, payment-panel price line and the new locked equivalent field all re-render in the selected currency via CryptAPI's convert endpoint (new session-gated `/api/fx`, per-currency rate cache, USD fallback while loading/unavailable).
  - Payment panel: a locked (read-only) field below "Amount to transfer" shows the transaction equivalent in the selected currency, marked with a nerd-fonts `cod-lock` SVG.

- **Chat & billing (review fixes)**
  - Streaming stop-loss: a chat stream can never bill more than the balance held when the model request began — the upstream read is aborted at that point and actual usage is billed, so accounts can no longer overdraft (previously the end-of-stream debit threw and was skipped, leaving free overage).
  - Model-context budget: chat history sent to the model is capped (default last 40 messages / 24k chars; `CHAT_HISTORY_MAX_MESSAGES`, `CHAT_HISTORY_MAX_CHARS`), newest-wins, current message always kept.

### Fixed

- **A page heartbeat served by another Worker isolate could bill seconds the chat stream was also billing.** The freeze that was meant to prevent it lived in per-isolate memory while the lock proving a stream ran lived in D1. With model-time-only billing (ADR-0001) there is one clock and no freeze to get wrong.
- **Stop-loss fired during free warmup.** The abort timer was armed at stream construction, so a cold model start could consume the balance budget and abort a stream that would have billed nothing. It is now armed when billing starts.
- **`npm run deploy` failed on the Durable Object migrations.** `7316a0c` removed the `v1`/`v2` declarations that created `PodController` and `UserPodController` while keeping `v3`, which deletes them. Wrangler replays the list from empty during `getPlatformProxy`, so the build aborted with "Cannot apply deleted_classes migration to non-existent class PodController". The history is restored; v1 and v2 are already applied on the deployed worker, so the replay is a no-op there.

- Login form: `?next=` is validated to path-form only (`src/lib/safe-next.ts`) before use in `router.push` and OAuth `callbackUrl`, closing a post-auth open redirect (absolute/protocol-relative URLs fall back to `/portal`).

- **Payments (CryptAPI best-practice gaps closed)**
  - Optional sender-IP allowlist for the gateway webhook (`CRYPTAPI_ALLOWED_IPS`; documented IPs 51.77.105.132 / 135.125.112.47). Off by default so IP rotation can't drop webhooks; signature verification stays the primary gate.
  - Underpayment/expiry now surfaces to the customer: portal shows a warning banner when a pending purchase settles as `underpaid` or `expired`, instead of silently closing the payment panel.
  - Underpaid confirmations emit an ops alert through the logger/alert-sink with coin, expected vs received USD.
  - Portal payment panel icons migrated to nerd-fonts SVG symbols (`cod-warning` asset in `public/icons/`).

### Added

- **Chat**
  - Delete chat threads from the sidebar: hover trash icon (nerd-fonts `cod-trash` SVG) deletes immediately on click, no confirmation dialog.
  - `DELETE /api/chats/[id]` removes the chat and its messages atomically, owner-checked.
  - Deletion is disabled while a stream is in flight to avoid racing its writes.

## [0.1.0] — 2026-09-27

Initial release: a ChatGPT-style proxy-agent web app on Next.js 16, deployed to
Cloudflare Workers (OpenNext), with crypto-denominated pay-as-you-go billing and
RunPod-backed model serving.

### Added

- **Auth**
  - next-auth v5 credentials auth (scrypt password hashing) with edge middleware route protection.
  - OAuth SSO (GitHub, Google) with provider logos on the login/signup buttons.
  - Verified-email enforcement: unverified OAuth emails are denied with a distinct user-visible error.
  - OAuth account linking gated on provider-verified emails.
  - Cloudflare Turnstile captcha on login and signup; middleware migrated to proxy-based execution.

- **Billing & payments**
  - CryptAPI payment gateway client with purchase lifecycle and idempotent confirmation, signature-verified webhooks (POST).
  - Pricing tiers 12/24/72/120 h at $1.59/h with tier discounts.
  - Atomic credits service: debit and purchase confirmation are atomic under D1, with a gross-underpayment guard and a minimum-amount check.
  - Portal payment panel: crypto coin picker with SVG icons and selected-state ring, Tron-red TRC-20 USDT, converted-coin amount display, deposit address with copy button ("Copied!" feedback) and side-by-side QR code.
  - `/me` endpoint.

- **Model serving & chat**
  - RunPod REST v2 client with pod warmup and idle auto-stop; handles `ERROR`/`EXITED` pod transitions.
  - Metered SSE chat proxy: debit on stream end, pod warmup events surfaced to the client.
  - Distributed per-user streaming lock (D1 TTL row + heartbeat) replacing the per-isolate in-memory set.
  - Billing starts at model request; pod warmup is free for users.

- **Observability**
  - Structured logger with pluggable sink; route lock, stream, webhook and pod logs route through it.
  - Webhook alert sink (`ALERT_WEBHOOK_URL`) with rate cap, wired via Next.js instrumentation.

- **UI**
  - Full UI: marketing pages, auth pages, portal with crypto purchase flow, ChatGPT-style chat.
  - Responsive buy panel (tier button grid, full-width buy button, vertically stacked layout).
  - Form accessibility: `id`/`name` + `autocomplete` on login, signup and chat fields.

- **Legal & docs**
  - NSW-tailored privacy policy and terms.
  - Project documentation under `docs/`.

### Fixed

- Gateway callback URL malformed — `BASE_URL` moved to wrangler vars (`https://proxyagent.rent`).
- Network-qualified CryptAPI tickers (`trc20_usdt` → `trc20/usdt`) and surfaced gateway error bodies; SOL mapped to `sol/sol` token path.
- RunPod v2 client uses the `status` field (verified against the live API).
- OAuth review follow-ups: `/user/emails` dedupe, `next` param preserved on deny, `AccessDenied` message handling.
- Solana SVG icon on the portal; icon coverage extracted into a testable module.

### Technical

- Dual-driver database design: Cloudflare D1 in production, better-sqlite3 locally.
- SQLite schema with users, credits and purchase tables; real D1 `database_id` configured.

[Unreleased]: https://github.com/peskycipher/proxyagent/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/peskycipher/proxyagent/releases/tag/v0.1.0