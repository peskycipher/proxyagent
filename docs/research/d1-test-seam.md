# D1 test seam — measured findings

All facts below were measured in this repo on 2026-11-30 against the installed toolchain, not recalled.

## A real D1 binding is available in tests

`wrangler` 4.147.0 exposes `getPlatformProxy` (verified: `Object.keys(require("wrangler"))` includes `getPlatformProxy`, `createTestHarness`, `unstable_startWorker`, `unstable_dev`). With the repo's `wrangler.jsonc` it returns a working `env.DB`:

```js
const p = await getPlatformProxy({ configPath: "wrangler.jsonc", persist: { path: ".wrangler/state-test" } });
await p.env.DB.prepare("SELECT 1 AS n").first(); // → { n: 1 }
await p.dispose();
```

The Durable Object warnings printed during this are the documented `getPlatformProxy` limitation (it starts a bindings-only proxy worker that does not register user DO classes). They are noise for a D1 test; `env.DB` works.

**Decision:** the schema and ledger tests can run against a real D1 adapter. `better-sqlite3` remains the fast local driver; it is no longer the only thing tested.

## Measured D1 behaviour (local miniflare D1)

| Behaviour | Result | Consequence for this repo |
|---|---|---|
| `db.batch([...])` per-statement `meta.changes` | `[1, 1, 0]` for insert, update-hit, update-miss | The ledger and lock guards can read "did my write match" from `meta.changes`, as `d1Driver` already does. |
| Foreign keys | enforced — `FOREIGN KEY constraint failed` | Deleting a purchase row while its ledger rows exist fails unless the delete is ordered. The local driver sets `foreign_keys = ON`, so both agree. |
| Partial unique index (`WHERE name IS NOT NULL`) | created, and multiple NULLs allowed | The `users.username` index works on D1. |
| `ALTER TABLE ... ADD COLUMN` | works | The migration list's ALTERs are valid on D1. |
| Multi-statement `prepare` | **accepted and executed**; `SELECT 1 AS a; SELECT 2 AS b` returned only `{b:2}`, and a trailing `CREATE TABLE` did create the table | **Divergence risk.** Local D1 runs the whole string and returns the last result; remote D1 is documented to execute one statement per `prepare`. A test against local D1 alone can pass where production fails. Tests must assert on end state, not on the returned row. |

Sources: executed against `node_modules/wrangler` 4.147.0 and `node_modules/miniflare` 5.20261001.0-alpha with this repo's `wrangler.jsonc`. Remote-D1 comparison is **UNCONFIRMED** in this environment (no remote test database was mutated); treat remote parity as a production check, not a unit test.

## Consequence for the schema work

Because the local D1 accepts multi-statement strings, the schema module must still split and run statements individually. A splitter test alone (`tests/db-schema.test.ts`) is necessary but not sufficient: the end-state comparison against the catalogue is what catches a statement that silently did not apply.
