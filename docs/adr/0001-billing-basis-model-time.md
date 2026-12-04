# Billing basis is model time

Billing charges model time only, per account: one clock per chat stream,
started when the upstream accepts the request and stopped at teardown, capped
at the balance the account held at admission. Page-open time, warmup before
the upstream accepts, and idle open tabs are never billed.

We reversed the 2026-09-28 page-open ("parking meter") plan because the code
billed page-open time while every contract surface — the terms, README,
portal, pricing basis, and the two-route parity story — says model time, and
because the freeze that was supposed to stop double-billing lived in
per-isolate memory while the lock proving a stream was running lived in D1.
A heartbeat served by another isolate billed the same seconds the stream
meter billed.

## Considered Options

- **Page-open plus model time, disclosed**: revenue-maximising, but requires
  rewriting the terms and every price surface, and makes the two stream
  routes bill differently unless the clock is per account.
- **Model time only** (chosen): matches the written contract, makes route
  parity true by construction, and deletes the freeze defect instead of
  relocating it.

## Consequences

- `/api/chat-presence` no longer bills; it exists to refresh the sliding
  session and report the balance.
- The stop-loss abort is armed when billing starts, not at stream
  construction, so free warmup cannot consume the balance budget.
- `users.open_billed_at` is retired: kept in the declaration for databases
  that already have it, written and read by nothing.
