# Deepen the rental, ledger, schema, and chat-stream modules

Architecture review: `/tmp/architecture-review-20261130-153031.html` (rev 2, 9 candidates). This spec turns that review into one shippable change set.

## Problem Statement

Nine shallow modules and one lying interface sit on the paths that take money and serve chat. Concretely:

- A stale chat stream can renew and then delete the *current* stream's lock, because the lock's identity is a user id with no owner token. That breaks the one-stream-per-account invariant the stop-loss cap depends on, and the lost-lock log can never fire to reveal it.
- The schema module does not know its own tables. DDL is split across a declared string and a migration list; the two drivers run them in different orders; four columns and one table exist only in migrations. Production silently lacked three tables until a route 500'd.
- The guarded-debit invariant is implemented three times, once inline inside a purchase confirmation batch.
- Three callers assemble the live-market quote themselves and publish two different field names for the same numbers.
- Rental status declares a required balance and 14 of 15 producers return a literal zero.
- Both billed routes rebuild the same gate/audit/meter sequence and own their own SQL.
- The operator's admin flag is decided in TypeScript at signup and re-asserted by SQL on every boot, so a demotion cannot survive a deploy.

## Solution

Deepen those modules one at a time, each behind a smaller interface with its behaviour tested through that interface. Every ticket lands green on one integration branch. Public routes, billing semantics, and user-visible behaviour stay the same except where a defect is being fixed.

## User Stories

1. As a user with two browser tabs, I want the second tab's send refused while the first is streaming, so that my balance is never spent by two streams at once.
2. As a user whose first tab went to sleep, I want the tab that took over to keep its lock, so that a stale tab cannot cancel my live stream.
3. As the operator, I want a lost lock to be logged, so that I can see when the one-stream rule was violated.
4. As a user, I want my displayed pack balance to be the true balance after start or stop, so that I can decide whether to buy more.
5. As a developer, I want a start or stop response to carry the same status shape as a poll, so that I cannot accidentally render a false zero.
6. As the operator, I want a missing production table to be logged at boot with its name, so that I learn before a user hits a 500.
7. As a developer, I want both database drivers to run the same migrations in the same order, so that local and production schemas cannot diverge.
8. As a developer, I want to state a table once, so that adding a column does not mean editing two lists.
9. As a developer, I want the database seam tested against a real D1 binding, so that D1-specific behaviour is not a blind spot.
10. As the operator, I want a debited balance to always have a matching ledger row, so that every charged second is auditable.
11. As a developer, I want the guarded debit written once, so that fixing a guard bug fixes every money path.
12. As a user, I want the portal and the My-GPU modal to show the same price, so that the price I am quoted is the price I am charged.
13. As a developer, I want one quote module returning rate, packs, and rentability, so that the two screens cannot drift.
14. As a user, I want a purchase to charge exactly the quoted pack price, so that a page left open cannot bill a stale rate.
15. As a developer, I want one billed-request module behind both stream routes, so that lock and ledger invariants are tested once.
16. As a user, I want the llama.cpp WebUI and the chat page to bill identically, so that neither route is a cheaper path.
17. As the operator, I want a deliberate admin demotion to survive a deploy, so that the flag means what the database says.
18. As a developer, I want rental policy separated from the vast client, so that billing arithmetic is testable without the network.
19. As a developer, I want the Hugging Face read behind a port, so that the analysis orchestration can be tested for failure.
20. As the operator, I want the spec and each ticket to close the way the tracker closes work, so that the review trail is complete.

## Seams

Test through existing seams; add no seam without a second adapter.

| Module | Seam | Adapters |
|---|---|---|
| Chat lock | `acquire` returns a lease token; `renew`/`release` take it | D1 row, in-memory |
| Schema | `ensure(db)` + `expectedTables()` | D1 (real, via wrangler proxy), better-sqlite3 |
| Ledger | `credit`/`debit` keyed by balance kind | D1/SQLite, in-memory |
| Quote | `quote(clusterId)` | live vast market, fixture |
| Rental lifecycle | policy module with injected vast port and model lookup | vast, fixture |
| Billed request | `open()` returning a stream handle | SSE route, byte-passthrough route |
| Rental status | `status(userId)` | D1 + vast, fixture |
| Admin flag | seed guarded by "no admin exists" | D1, SQLite |
| Hub read | `HubPort` | Hugging Face, fixture |

## Implementation Decisions

- **Lock ownership.** Acquisition returns an opaque lease token. Every renew and release matches on user id **and** token. A stale holder's renew matches zero rows and reports the lock lost. The token is generated per acquisition and stored in the existing lock row; no schema change beyond adding a token column.
- **One schema authority.** Tables and columns are declared once, in order. Both drivers run the same ordered migration list **sequentially**; the D1 path stops using `Promise.all`. It cannot be one all-or-nothing batch, because `ALTER TABLE ADD COLUMN` has no `IF NOT EXISTS` form and a duplicate-column error aborts a whole D1 batch (see `docs/research/sql-portability.md` §4). Tolerance for already-applied migrations is per statement.
- **Schema self-check.** The schema module exposes the table names it requires. On first use it compares them against the live catalogue and logs a named mismatch instead of failing later in a route.
- **Ledger kinds.** One ledger module keyed by a discriminated kind (account | pack + cluster). It supplies both the standalone credit/debit calls and the statements a purchase confirmation batch composes, so the guard exists once.
- **Quote shape.** `Quote = { rateCents: number | null; packs: PackPrice[] | null; rentable: boolean }`. Routes serialise it with their existing field names during migration, then converge on one shape. Purchase charges from the same quote call.
- **Rental status.** One constructor that always reads the paying balance. The row-only variant becomes module-private.
- **Billed request.** One module owns target selection, gate, audit row, stream construction, and teardown. Each route supplies only a response adapter.
- **Operator seed.** The admin flag is set by a one-time seed guarded on "no admin exists", not by an SQL statement replayed every boot. `createUser` stops encoding policy.
- **Testing.** Interface-level tests against the deepest seam available; the D1 adapter is tested against a real binding via `getPlatformProxy` (proven to execute SQL in this repo). Existing better-sqlite3 tests stay for the local driver.

## Testing Decisions

A good test here exercises observable behaviour through a module's interface: a lock is or is not held, a balance moved with a ledger row, a quote is or is not unavailable, a status carries the true balance. Tests must not assert internal SQL text or private helpers.

- **Chat lock**: acquire/contend/takeover/renew-after-takeover/release-by-stale-holder. Prior art: `tests/chat-lock.test.ts`.
- **Schema**: declared tables equal actual tables on both drivers; ordered migrations; a migration that depends on a prior one. Prior art: `tests/db-schema.test.ts`.
- **Ledger**: debit guard, credit once, purchase confirmation writes both balance and ledger. Prior art: `tests/atomicity.test.ts`, `tests/credits.test.ts`.
- **Quote**: selected offer pricing, margin, unavailable market, rentable-but-unpriced. Prior art: `tests/provision-pricing.test.ts`, `tests/gpu-catalog.test.ts`.
- **Rental status**: balance is always read; start and poll return the same shape. Prior art: `tests/gpu-start-lease.test.ts`.
- **Billed request**: one lock per account across both routes; stop-loss cap. Prior art: `tests/billed-stream.test.ts`.
- **Admin seed**: seeded once, demotion survives a second pass. Prior art: `tests/oauth-users.test.ts`.

## Out of Scope

- Changing the vast.ai or Modal providers, model catalogue, or pricing basis.
- New user-facing features, UI redesigns, or copy changes beyond defect fixes.
- Migrating to Drizzle, Prisma, or any query builder.
- Durable Object storage API changes.
- Retiring the legacy RunPod rollback path.

## Further Notes

- Research notes: `docs/research/d1-test-seam.md`, `docs/research/sql-portability.md`.
- Vocabulary: `GLOSSARY.md`. No ADRs exist yet; decisions recorded here are the first.
- The chat-lock defect is the only one in this set that permits a money bug today, so it leads the queue.
