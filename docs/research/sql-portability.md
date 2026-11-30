# SQL portability — D1 ⇄ better-sqlite3

Scope: the idioms this repo's database module depends on — upsert leases, conditional updates read via change counts, foreign keys, and batch ordering. Claims are primary-sourced (sqlite.org, developers.cloudflare.com) or measured in this repo on 2026-11-30.

## 1. Upsert lease claim

```sql
INSERT INTO locks (user_id, token, expires_at) VALUES (?,?,?)
ON CONFLICT(user_id) DO UPDATE
  SET token = excluded.token, expires_at = excluded.expires_at
  WHERE locks.expires_at <= ?;
```

Atomic and race-free: yes. The trailing `WHERE` is SQLite's documented no-op switch ("The only use for the WHERE clause at the end of the DO UPDATE is to optionally change the DO UPDATE into a no-op", https://sqlite.org/lang_upsert.html §2.1). One statement is one implicit transaction, and concurrent claims serialize (one write transaction at a time; D1 processes queries one at a time per database, https://developers.cloudflare.com/d1/platform/limits/).

**Footgun:** `ON CONFLICT(user_id) WHERE …` is conflict-target *index inference*, not a row filter. The predicate belongs after `SET`.

Measured with `better-sqlite3` in this repo:

| Step | `changes` |
|---|---|
| First acquire (no row) | 1 |
| Second acquire while held and unexpired | 0, token unchanged |
| Acquire after expiry | 1, token replaced |
| Renew with superseded token | 0 |
| Release with superseded token | 0, current row survives |
| Renew / release with current token | 1 |

SQLite counts a row as changed even when the new values equal the old ones (https://sqlite.org/forum/info/03c59d5bca647046), so "claimed" must be inferred from the predicate, never from equal values.

## 2. Token-conditional write, read via change count

`UPDATE … WHERE user_id = ? AND token = ?` then read `changes` (better-sqlite3) or `meta.changes` (D1). 0 means the token was stale and no row was touched.

- better-sqlite3: `sqlite3_changes()`, forced to 0 when `total_changes()` does not move (`node_modules/better-sqlite3/src/objects/statement.cpp:167-177`).
- D1: `D1Result.meta.changes` (https://developers.cloudflare.com/d1/worker-api/return-object/), per statement. `batch()` returns one result per statement, in array order (https://developers.cloudflare.com/d1/worker-api/d1-database/ §batch).

Measured on local D1 via `getPlatformProxy`: a batch of insert / update-hit / update-miss returned `meta.changes` `[1, 1, 0]`.

**Divergence to remember:** miniflare computes changes as a `total_changes()` delta (`node_modules/miniflare/dist/src/workers/d1/database.worker.js:154-176`), which includes rows written by triggers and foreign-key actions; `sqlite3_changes()` excludes them. Equal today (no triggers, no cascades), unequal if either is added.

## 3. Foreign keys

D1 always enforces them and user queries cannot disable it (https://developers.cloudflare.com/d1/sql-api/foreign-keys/). better-sqlite3 is compiled with `SQLITE_DEFAULT_FOREIGN_KEYS=1` (`node_modules/better-sqlite3/deps/defines.gypi:14`), and this repo's local driver also sets the pragma explicitly. Local and D1 agree; the pragma is belt-and-braces.

Measured: an orphaned reference failed on local D1 with `FOREIGN KEY constraint failed`.

## 4. Batch ordering, and why migrations cannot be one batch

D1 `batch()` executes statements sequentially, non-concurrently, in array order, returning results in the same order; a failure aborts the whole sequence (https://developers.cloudflare.com/d1/worker-api/d1-database/ §batch).

Two consequences for the migration pass:

1. `ALTER TABLE … ADD COLUMN` has **no `IF NOT EXISTS` form** (https://sqlite.org/lang_altertable.html §4), so re-running one raises "duplicate column name".
2. Inside a batch, that error aborts every remaining statement. Duplicate-column tolerance therefore cannot be expressed as "batch them and swallow the error".

So the correct shape is: **sequential** execution with per-statement duplicate tolerance, never `Promise.all`, and never one all-or-nothing batch. The current D1 path uses `Promise.all` of individual `run()` calls, which offers neither ordering nor atomicity.

## 5. Measured local-D1-only divergence

Local D1 (miniflare) accepts a multi-statement `prepare`: `SELECT 1 AS a; SELECT 2 AS b` returned only `{b:2}`, and a trailing `CREATE TABLE` in the same string did create the table. Remote D1 executes one statement per `prepare`. A test that runs only against local D1 can therefore pass where production fails, so schema tests must assert on end state, not on the returned row. Remote parity is a production check, not a unit test.
