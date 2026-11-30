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
