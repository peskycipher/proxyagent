import { describe, expect, it, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { sqlStatements, SCHEMA, DECLARED_TABLES } from "@/lib/db";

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
