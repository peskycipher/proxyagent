# Glossary

Domain terms for proxy-agent. Use these words in issues, specs, tests, and code.

## Chat

- **Chat stream** — one in-flight model response delivered to a browser over SSE. Exactly one may run per account at a time.
- **Chat lock** — the expiring claim that enforces one chat stream per account.
- **Lease** — a lock's proof of ownership. Acquiring a lock returns a lease carrying an owner token; renewing or releasing without the current token matches nothing, so a superseded holder cannot touch the new holder's lock.
- **Chat presence** — the 10 s heartbeat from an open chat page that bills page-open time.
- **Billed request** — the shared sequence behind every stream that charges the user: gate (lock + balance), audit row, upstream call, metering, teardown.

## Money

- **Ledger** — the append-only `credit_txns` record of every balance move. A balance move without a ledger row never happens.
- **Account balance** — prepaid seconds for the shared model, stored per user.
- **Guard** — the `balance >= delta` predicate that makes a debit atomic. One guard, expressed once, in the ledger.

## Schema

- **Declared schema** — the tables and columns this application requires, written once.
- **Migration pass** — the ordered application of declared changes to an existing database. Both drivers run the same list in the same order, tolerating only changes already applied.
- **Driver** — the adapter behind the database seam: D1 on Cloudflare, better-sqlite3 locally.

## Model serving

- **Served model** — the llama.cpp model Modal runs for chat (`LLAMA_MODEL_ID`, matching the server's `--alias`).
- **Warmup** — the `/health` poll before the first token; time spent warming is not billed.

## Chat (added 2026-12-01)

- **Stream phase** — what a chat stream is doing, from a closed set: `warmup`, `thinking`, `answering`. Each phase carries its own copy; the billing rule (which phases bill) lives beside the phases.
- **Stream generation** — the identity of one send. Frames from a superseded generation are dropped, so a stream cannot write into a thread its user has left.

## Money (added 2026-12-01)

- **Balance state** — the single derived reading of the account balance: `ok`, `low`, or `spent`, with `unknown` before the first read. One threshold decides it; screens render the state instead of comparing seconds.

## Payments (added 2026-12-01)

- **Payment rail** — a settlement path for a purchase. CryptAPI carries every coin except XMR; BTCPay carries XMR.
- **Settlement** — the single step that turns a confirmed payment into a credited balance, an ops notification, and a telemetry event. Both rails settle the same way.
- **Relay gate** — the relay's admission decision over a request: health, forward, or refuse. Holds the token, onion-shape, and `/api/`-prefix rules.
