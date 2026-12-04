# Glossary

Domain terms for proxy-agent. Use these words in issues, specs, tests, and code.

## Chat

- **Chat stream** — one in-flight model response delivered to a browser over SSE. Exactly one may run per account at a time.
- **Chat lock** — the expiring claim that enforces one chat stream per account.
- **Lease** — a lock's proof of ownership. Acquiring a lock returns a lease carrying an owner token; renewing or releasing without the current token matches nothing, so a superseded holder cannot touch the new holder's lock.
- **Chat presence** — the 10 s authenticated heartbeat from an open chat page. It refreshes the sliding session and reads the balance; it bills nothing.
- **Billed request** — the shared sequence behind every stream that charges the user: gate (lock + balance), audit row, upstream call, billing clock, teardown.
- **Billing clock** — the one clock that charges a chat stream: model time from the accepted upstream request to teardown, capped at the balance held at admission.
- **Billable seconds** — whole seconds of model time a stream may charge: elapsed time rounded up to a whole second, never more than the admission balance.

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
- **Warmup** — the `/health` poll before the upstream request; time spent warming is not billed, because the billing clock starts at the accepted request.

## Chat (added 2026-12-01)

- **Stream phase** — what a chat stream is doing, from a closed set: `warmup`, `thinking`, `answering`. Each phase carries its own copy; the billing rule (which phases bill) lives beside the phases.
- **Stream generation** — the identity of one send. Frames from a superseded generation are dropped, so a stream cannot write into a thread its user has left.

## Money (added 2026-12-01)

- **Balance state** — the single derived reading of the account balance: `ok`, `low`, or `spent`, with `unknown` before the first read. One threshold decides it; screens render the state instead of comparing seconds.

## Payments (added 2026-12-01)

- **Payment rail** — a settlement path for a purchase. CryptAPI carries every coin except XMR; BTCPay carries XMR.
- **Settlement** — the single step that turns a confirmed payment into a credited balance, an ops notification, and a telemetry event. Both rails and reconciliation call the same module.
- **Settlement reference** — the rail's own proof that money arrived: a CryptAPI uuid, a BTCPay invoice id, or a reconciliation reference. Recorded once, separately from the rail's charge id.
- **Relay gate** — the relay's admission decision over a request: health, forward, or refuse. Holds the token, onion-shape, and `/api/`-prefix rules. Both relay editions run the same decision, held equal by a conformance table.
- **Onion leak** — any response header or log line that names the hidden service: `Onion-Location`, an onion-bearing `Location`, or an onion embedded in any header value. Both relays scrub it; the scrubber is half of the conformance table beside the admission gate.
- **Unconfigured vs misconfigured** — an unset BTCPay block is a normal state (XMR is not offered, nothing logs); a partial or refused one is a fault whose reason is named once at startup. `btcpayConfig()` is pure because the coin picker calls it on every render.
- **Relay-only transport** — the property `btcpayConfig()` enforces: an https relay URL plus its own `BTCPAY_RELAY_TOKEN`. An onion, an `http://` URL, or a missing token is unconfigured, never a direct fallback.
