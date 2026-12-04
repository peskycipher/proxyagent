import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { MockInstance } from "vitest";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

// The declaration is the only list of tables. Nothing here reads its text: a
// boot materialises a database, and the assertions run against that database.

const TMP = path.join(process.cwd(), "data", "test-db-schema.db");

/**
 * Every column a query in this application names. A declaration that drops one
 * leaves the column absent from the materialised table, and this test fails.
 */
const QUERIED_COLUMNS: Record<string, readonly string[]> = {
  users: ["id", "email", "password_hash", "balance_seconds", "open_billed_at", "avatar", "username", "created_at"],
  purchases: [
    "id", "user_id", "gateway_ref", "settlement_ref", "coin", "address_in", "seconds",
    "amount_usd_cents", "status", "created_at", "confirmed_at", "nonce",
  ],
  credit_txns: ["id", "user_id", "delta_seconds", "reason", "ref", "created_at"],
  chats: ["id", "user_id", "title", "created_at"],
  messages: ["id", "chat_id", "role", "content", "billed_seconds", "created_at"],
  chat_locks: ["user_id", "token", "expires_at"],
  linked_accounts: [
    "user_id", "provider", "provider_account_id", "provider_email",
    "provider_picture", "created_at",
  ],
};

function removeDb() {
  for (const file of [TMP, `${TMP}-wal`, `${TMP}-shm`]) fs.rmSync(file, { force: true });
}

/**
 * Boot the module against TMP the way a process does. The import is dynamic
 * because the module memoises its database: each boot needs a fresh module
 * graph after APP_DB_PATH changes.
 */
async function boot() {
  vi.resetModules();
  const dbMod = await import("@/lib/db");
  return { dbMod, db: await dbMod.getDb() };
}

/** A database file built outside the module, so a boot has to upgrade it. */
function createFixture(sql: string) {
  const fixture = new Database(TMP);
  fixture.exec("PRAGMA foreign_keys = ON");
  fixture.exec(sql);
  fixture.close();
}

/** The failure messages a boot wrote, in call order. */
function loggedErrors(spy: MockInstance): string[] {
  return spy.mock.calls.map(([message]) => String(message));
}

let errors: MockInstance;

beforeEach(() => {
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  removeDb();
  process.env.APP_DB_PATH = TMP;
  errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  removeDb();
  delete process.env.APP_DB_PATH;
  vi.restoreAllMocks();
});

describe("a database materialised from the declaration", () => {
  it("has every table and every column a query names", async () => {
    const { SCHEMA, sqlStatements, DECLARED_TABLES } = await import("@/lib/db");
    // The declaration on its own: no boot, so the compatibility pass cannot
    // supply a column the declaration forgot to write down.
    const declaration = new Database(TMP);
    for (const sql of sqlStatements(SCHEMA)) declaration.exec(sql);

    const tables = (
      declaration
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>
    ).map((row) => row.name);

    // The required-table list is read off the declaration, so it names every
    // table the declaration creates. Adding a table to the declaration is one
    // edit: this comparison and the list both follow it.
    expect([...DECLARED_TABLES].sort()).toEqual(tables.sort());

    for (const [table, columns] of Object.entries(QUERIED_COLUMNS)) {
      expect(DECLARED_TABLES, `${table} is no longer declared`).toContain(table);
      const info = declaration.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      expect(
        columns.filter((column) => !info.some((row) => row.name === column)),
        `${table} is missing a column a query names`,
      ).toEqual([]);
    }
    declaration.close();
  });

  it("enforces the uniqueness the upserts and username lookup rely on", async () => {
    const { db } = await boot();
    const user = (id: string, email: string, username: string | null) =>
      db.run(
        "INSERT INTO users (id, email, password_hash, balance_seconds, username, created_at) VALUES (?,?,?,0,?,?)",
        id,
        email,
        "x",
        username,
        Date.now(),
      );

    await user("u1", "u1@example.com", "alice");
    // Unset usernames do not collide; the index is partial.
    await user("u2", "u2@example.com", null);
    await user("u3", "u3@example.com", null);
    await expect(user("u4", "u4@example.com", "alice")).rejects.toThrow(/UNIQUE/);

    // One provider identity belongs to at most one local user.
    const link = (userId: string) =>
      db.run(
        "INSERT INTO linked_accounts (user_id, provider, provider_account_id, created_at) VALUES (?, 'google', 'g-1', ?)",
        userId,
        Date.now(),
      );
    await link("u1");
    await expect(link("u2")).rejects.toThrow(/UNIQUE/);

    // The chat lock is one row per account: the lease upsert's conflict target.
    const lock = () =>
      db.run("INSERT INTO chat_locks (user_id, token, expires_at) VALUES ('u1', 't', ?)", Date.now());
    await lock();
    await expect(lock()).rejects.toThrow(/UNIQUE/);
  });

  it("logs no failure when it boots a database it just declared", async () => {
    await boot();
    expect(loggedErrors(errors)).toEqual([]);
  });

  it("boots a schema-only database: the declaration seeds no rows", async () => {
    const { dbMod, db } = await boot();
    for (const table of dbMod.DECLARED_TABLES) {
      const row = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
      expect(row?.n, `${table} has a seeded row`).toBe(0);
    }
  });
});

describe("a database that predates the declared columns", () => {
  const LEGACY = `
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      balance_seconds INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE purchases (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      gateway_ref TEXT,
      coin TEXT NOT NULL,
      address_in TEXT,
      seconds INTEGER NOT NULL,
      amount_usd_cents INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL,
      confirmed_at INTEGER
    );
    CREATE TABLE credit_txns (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      delta_seconds INTEGER NOT NULL,
      reason TEXT NOT NULL,
      ref TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE chats (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      title TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL REFERENCES chats(id),
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      billed_seconds INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE chat_locks (
      user_id TEXT PRIMARY KEY REFERENCES users(id),
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE linked_accounts (
      user_id TEXT NOT NULL REFERENCES users(id),
      provider TEXT NOT NULL,
      provider_account_id TEXT NOT NULL,
      provider_email TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, provider)
    );
    INSERT INTO users (id, email, password_hash, balance_seconds, created_at)
      VALUES ('u_legacy', 'legacy@example.com', 'x', 42, 1);
  `;

  it("gains every column the declaration has, keeping the rows", async () => {
    createFixture(LEGACY);

    const { db } = await boot();

    for (const [table, columns] of Object.entries(QUERIED_COLUMNS)) {
      const info = await db.all<{ name: string }>(`PRAGMA table_info(${table})`);
      expect(
        columns.filter((column) => !info.some((row) => row.name === column)),
        `${table} did not reach the declaration`,
      ).toEqual([]);
    }
    const legacy = await db.get<{ balance_seconds: number }>(
      "SELECT balance_seconds FROM users WHERE id = 'u_legacy'",
    );
    expect(legacy?.balance_seconds).toBe(42);
    // Every compatibility change was needed, so none was "already applied".
    expect(loggedErrors(errors)).toEqual([]);
  });
});

describe("boot tolerance and mismatch reporting", () => {
  it("tolerates changes it already applied, without logging a failure", async () => {
    await boot(); // a database fully up to date
    // A second boot replays the declaration and every compatibility change;
    // each one is already applied, and a boot must treat that as normal.
    await boot();
    expect(loggedErrors(errors)).toEqual([]);
  });

  it("names every declared table the database does not have", async () => {
    // A view holds the name `chats`, so CREATE TABLE IF NOT EXISTS leaves it
    // alone and the table the declaration promised is absent. This is the
    // shape of a boot that cannot create a table.
    createFixture("CREATE VIEW chats AS SELECT 1 AS id");

    await boot();

    const mismatch = errors.mock.calls.find(
      ([message]) => message === "schema mismatch: declared tables missing from the database",
    );
    expect(mismatch, "a missing declared table was not reported").toBeTruthy();
    expect(mismatch?.[1]).toEqual({ missing: ["chats"] });
  });
});

describe("statement splitting", () => {
  it("drops a comment instead of splitting inside it", async () => {
    // The splitter strips `--` before splitting on `;`. A comment carrying a
    // semicolon once split mid-sentence, and the English tail was prepared as
    // SQL, failing the whole D1 schema batch.
    const { sqlStatements } = await import("@/lib/db");
    expect(sqlStatements("-- a; b\nCREATE TABLE t (x TEXT);\n-- c; d\n")).toEqual([
      "CREATE TABLE t (x TEXT)",
    ]);
  });
});

// The D1 adapter is the deployment target; drive the real boot path against a
// real D1 binding rather than assuming parity with better-sqlite3.
const d1 = vi.hoisted(() => ({ binding: null as unknown }));

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => ({ env: d1.binding ? { DB: d1.binding } : {} }),
}));

describe("D1 adapter against a real binding", () => {
  let dispose: (() => Promise<void>) | null = null;
  let binding: {
    prepare(sql: string): { all<T>(): Promise<{ results?: T[] }> };
  } | null = null;

  beforeAll(async () => {
    try {
      const { getPlatformProxy } = await import("wrangler");
      const proxy = await getPlatformProxy<{ DB: typeof binding }>({
        configPath: "wrangler.jsonc",
        persist: { path: ".wrangler/state-test" },
      });
      binding = proxy.env.DB;
      d1.binding = binding;
      dispose = () => proxy.dispose();
    } catch {
      binding = null; // wrangler proxy unavailable in this environment
    }
  }, 120_000);

  afterAll(async () => {
    await dispose?.();
    d1.binding = null;
    fs.rmSync(".wrangler/state-test", { recursive: true, force: true });
  });

  it("creates every declared table on D1", async () => {
    if (!binding) return; // environment without a D1 proxy: the sqlite boot covers it
    const { dbMod } = await boot();

    const res = await binding
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all<{ name: string }>();
    const live = new Set((res.results ?? []).map((r) => r.name));
    for (const table of dbMod.DECLARED_TABLES) {
      expect(live, `${table} not created on D1`).toContain(table);
    }
    expect(loggedErrors(errors)).toEqual([]);
  }, 120_000);
});
