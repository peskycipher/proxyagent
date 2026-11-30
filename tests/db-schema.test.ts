import { describe, expect, it, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { sqlStatements, SCHEMA, MIGRATIONS, DECLARED_TABLES, declarationStatements } from "@/lib/db";

// Regression: SCHEMA was split on ";" without stripping "--" comments. A
// comment whose prose contained a semicolon ("advances billed_upto; the
// UserPodController alarm loop ...") split mid-sentence, so the tail was
// prepared as SQL. The whole D1 batch then failed and every table declared
// after that comment was never created, 500ing every D1-backed route.
describe("SCHEMA statement splitting", () => {
  const statements = sqlStatements(SCHEMA);

  it("emits only executable SQL, never comment prose", () => {
    const nonSql = statements.filter(
      (s) => !/^(CREATE|INSERT|UPDATE|DELETE|ALTER|PRAGMA)/i.test(s),
    );
    expect(nonSql).toEqual([]);
  });

  it("keeps every table the app queries", () => {
    const sql = statements.join(";\n");
    for (const table of DECLARED_TABLES) {
      expect(sql, `${table} missing from SCHEMA`).toMatch(
        new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`),
      );
    }
  });

  it("does not split on a semicolon inside a comment", () => {
    const parts = sqlStatements("-- a; b\nCREATE TABLE t (x TEXT);\n-- c; d\n");
    expect(parts).toEqual(["CREATE TABLE t (x TEXT)"]);
  });

  it("declares columns that previously existed only in migrations", () => {
    const sql = statements.join(";\n");
    // Each of these shipped as an ALTER on an older table; a fresh database
    // must get them from the declaration itself.
    for (const [table, column] of [
      ["purchases", "cluster_id"],
      ["purchases", "nonce"],
      ["users", "account_type"],
      ["offered_models", "config"],
      ["chat_locks", "token"],
    ] as const) {
      const create = sql.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([\\s\\S]*?)\\n\\);`));
      expect(create, `${table} not declared`).not.toBeNull();
      expect(create![1], `${table}.${column} missing`).toMatch(new RegExp(`\\b${column}\\b`));
    }
  });
});

// The declaration must produce the tables it promises on a real database, not
// just look right as text. better-sqlite3 is the fast local driver.
describe("declared schema materialises", () => {
  it("creates every declared table from SCHEMA alone", async () => {
    const { default: Database } = await import("better-sqlite3");
    const file = path.join(os.tmpdir(), `schema-test-${process.pid}-${Date.now()}.db`);
    try {
      const db = new Database(file);
      db.exec("PRAGMA foreign_keys = ON");
      for (const sql of sqlStatements(SCHEMA)) db.exec(sql);
      const live = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>)
          .map((r) => r.name),
      );
      for (const table of DECLARED_TABLES) expect(live, `${table} not created`).toContain(table);
      db.close();
      // The unique-name index lives in the ordered changes, not the
      // declaration: a database that predates the column must add it first,
      // and an index statement before its column fails. A boot therefore runs
      // the whole list, which the replay test below covers.
      const db2 = new Database(file);
      for (const sql of MIGRATIONS) {
        try {
          db2.exec(sql);
        } catch (e) {
          expect(String((e as Error).message)).toMatch(/duplicate column|already exists/i);
        }
      }
      const indexes = (
        db2.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(indexes).toContain("idx_users_username");
      db2.close();
    } finally {
      fs.rmSync(file, { force: true });
    }
  });
});

// The D1 adapter is the deployment target; test it against a real D1 binding
// rather than assuming parity with better-sqlite3.
describe("D1 adapter against a real binding", () => {
  let dispose: (() => Promise<void>) | null = null;
  let db: {
    prepare(sql: string): {
      run(): Promise<unknown>;
      all<T>(): Promise<{ results?: T[] }>;
    };
  } | null = null;

  beforeAll(async () => {
    try {
      const { getPlatformProxy } = await import("wrangler");
      const proxy = await getPlatformProxy<{ DB: typeof db }>({
        configPath: "wrangler.jsonc",
        persist: { path: ".wrangler/state-test" },
      });
      db = proxy.env.DB;
      dispose = () => proxy.dispose();
    } catch {
      db = null; // wrangler proxy unavailable in this environment
    }
  }, 120_000);

  afterAll(async () => {
    await dispose?.();
    fs.rmSync(".wrangler/state-test", { recursive: true, force: true });
  });

  it("creates every declared table on D1", async () => {
    if (!db) return; // environment without a D1 proxy: covered by the sqlite test
    for (const sql of sqlStatements(SCHEMA)) {
      await db.prepare(sql).run().catch(() => undefined);
    }
    const res = await db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all<{ name: string }>();
    const live = new Set((res.results ?? []).map((r) => r.name));
    for (const table of DECLARED_TABLES) expect(live, `${table} not created on D1`).toContain(table);
  }, 120_000);
});

// The declaration is the single authority. A database built from it, then
// replayed against the ordered changes, must be identical: a column that
// exists in only one of the two lists is the bug this catches.
describe("declaration and migration pass agree", () => {
  const columnsOf = (db: { prepare: (sql: string) => { all: () => unknown } }) => {
    const out: Record<string, string[]> = {};
    for (const table of DECLARED_TABLES) {
      const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      out[table] = rows.map((r) => r.name).sort();
    }
    return out;
  };

  it("replaying the ordered changes on a declared database changes nothing", async () => {
    const { default: Database } = await import("better-sqlite3");
    const file = path.join(os.tmpdir(), `schema-replay-${process.pid}-${Date.now()}.db`);
    try {
      const db = new Database(file);
      // Exactly what a boot does: the declaration, then every ordered change,
      // tolerating the ones already applied. A fresh database therefore runs
      // each ALTER against a table that already has the column, which is the
      // normal case and must not be fatal.
      for (const sql of declarationStatements()) {
        try {
          db.exec(sql);
        } catch (e) {
          expect(String((e as Error).message)).toMatch(/duplicate column|already exists/i);
        }
      }
      const before = columnsOf(db);
      // Every migration is already-applied on this database. Each must be
      // tolerated, not fatal, or a boot would log a schema failure it did not
      // have.
      for (const sql of MIGRATIONS) {
        try {
          db.exec(sql);
        } catch (e) {
          expect(String((e as Error).message)).toMatch(/duplicate column|already exists/i);
        }
      }
      expect(columnsOf(db)).toEqual(before);
      db.close();
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it("every column the migration pass names is declared in SCHEMA", () => {
    // Read the declaration as text: a column added to one list and not the
    // other is exactly the divergence this pins.
    // Group the declaration's statements by table; sqlStatements has already
    // stripped each terminator, so a regex over a joined string would silently
    // slice to nothing and pass.
    const blocks = new Map<string, string>();
    for (const stmt of sqlStatements(SCHEMA)) {
      const m = /CREATE TABLE IF NOT EXISTS (\w+)/i.exec(stmt);
      if (m) blocks.set(m[1], stmt);
    }
    for (const sql of MIGRATIONS) {
      const m = /ALTER TABLE (\w+) ADD COLUMN (\w+)/i.exec(sql);
      if (!m) continue;
      const [, table, column] = m;
      const block = blocks.get(table);
      expect(block, `${table} not found in SCHEMA`).toBeTruthy();
      expect(block, `${table}.${column} missing from SCHEMA`).toMatch(
        new RegExp(`\\b${column}\\b`),
      );
    }
  });

  it("carries no seed statements: the DDL list is schema only", () => {
    // A seed here replays on every boot and is policy in a statement array.
    for (const sql of MIGRATIONS) {
      expect(sql).not.toMatch(/^\s*INSERT/i);
      expect(sql).not.toMatch(/^\s*UPDATE/i);
    }
  });
});
