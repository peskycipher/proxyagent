# Glossary

Domain terms for proxy-agent. Use these words in issues, specs, tests, and code.

## Chat

- **Chat stream** — one in-flight model response delivered to a browser over SSE. Exactly one may run per account at a time.
- **Chat lock** — the expiring claim that enforces one chat stream per account.
- **Lease** — a lock's proof of ownership. Acquiring a lock returns a lease carrying an owner token; renewing or releasing without the current token matches nothing, so a superseded holder cannot touch the new holder's lock.
- **Chat presence** — the 10 s heartbeat from an open chat page that bills page-open time and reports the backend pill.
- **Billed request** — the shared sequence behind every stream that charges the user: gate (lock + balance), audit row, upstream call, metering, teardown.

## Money

- **Ledger** — the append-only `credit_txns` record of every balance move. A balance move without a ledger row never happens.
- **Account balance** — prepaid seconds for the shared model, stored per user.
- **Pack** — prepaid seconds for one GPU cluster, stored per user and cluster. A pack is bought for a cluster and consumed by that cluster's rental.
- **Guard** — the `balance >= delta` predicate that makes a debit atomic. One guard, expressed once, in the ledger.
- **Balance kind** — which balance a move applies to: `account` for the shared model, `pack` for one cluster.

## GPU rental

- **Cluster** — a machine shape (GPU model × count) able to run a model.
- **Rental** — one dedicated instance rented for a user on one cluster. At most one per user; starting a different cluster destroys the current one.
- **Start lease** — the self-expiring reservation that serialises instance creation per user, so two racing starts rent once.
- **Live market** — the current vast.ai offer search. Prices come from here and nowhere else; a missing price is "unavailable", never a catalogue estimate.
- **Quote** — the priced answer for a cluster: the selected offer's rate, the pack prices derived from it, and whether anything is rentable. One shape, every caller.
- **Idle tick** — the 30 s reconcile that bills rental uptime and enforces destroy on idle timeout or exhausted balance.
- **Rental status** — the user-facing view of a rental: state, cluster, instance, endpoint, and the balance that pays for it. Every producer reads the balance; there is no placeholder.
- **Rental port** — the far side of rental policy: rent, inspect, destroy, health, and the model to serve. Production is the vast client plus the model registry; tests use a fixture.

## Schema

- **Declared schema** — the tables and columns this application requires, written once.
- **Migration pass** — the ordered application of declared changes to an existing database. Both drivers run the same list in the same order, tolerating only changes already applied.
- **Seed** — work that must happen exactly once per database, recorded in `app_seeds` rather than inferred from existing rows.
- **Driver** — the adapter behind the database seam: D1 on Cloudflare, better-sqlite3 locally.

## Model provisioning

- **Offered model** — a model an admin has made rentable, from a Hugging Face repo.
- **Hub read** — reading a Hugging Face repo's README, file list, and weight sizes during analysis, behind the hub port.
