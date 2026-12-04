/**
 * Database layer with two drivers behind one async interface:
 * - Workers/Cloudflare: D1 binding (`DB`) via getCloudflareContext
 * - Local dev & tests: better-sqlite3 file DB (same schema, auto-init)
 *
 * All statements are plain SQL; params are positional (?).
 */

export interface DbStmt {
  sql: string;
  params?: unknown[];
}

export interface DbRunResult {
  changes: number;
}

export interface Db {
  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]>;
  run(sql: string, ...params: unknown[]): Promise<DbRunResult>;
  /** Atomic: statements run sequentially; the whole batch rolls back on error. */
  batch(stmts: DbStmt[]): Promise<DbRunResult[]>;
}

// ---------------------------------------------------------------------------
// Local driver (better-sqlite3, loaded lazily so it is never imported in a
// Worker runtime where native addons cannot load)
// ---------------------------------------------------------------------------

type SqliteDb = import("better-sqlite3").Database;

function localDriver(db: SqliteDb): Db {
  return {
    async get<T>(sql: string, ...params: unknown[]): Promise<T | undefined> {
      try {
        return db.prepare(sql).get(...params) as T | undefined;
      } catch (e) {
        throw new Error(`db.get error: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    async all<T>(sql: string, ...params: unknown[]): Promise<T[]> {
      try {
        return db.prepare(sql).all(...params) as T[];
      } catch (e) {
        throw new Error(`db.all error: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    async run(sql: string, ...params: unknown[]): Promise<DbRunResult> {
      try {
        const res = db.prepare(sql).run(...params);
        return { changes: res.changes };
      } catch (e) {
        throw new Error(`db.run error: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    async batch(stmts: DbStmt[]): Promise<DbRunResult[]> {
      const stmt = (s: DbStmt) => db.prepare(s.sql).run(...(s.params ?? []));
      try {
        const txn = db.transaction((list: DbStmt[]) => list.map(stmt));
        return txn(stmts).map((r) => ({ changes: r.changes }));
      } catch (e) {
        throw new Error(`db.batch error: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
  };
}

type BetterSqlite3Ctor = new (file: string, options?: unknown) => SqliteDb;

/**
 * Bring a local database up to the declaration, through the same executor the
 * D1 driver uses. The driver is synchronous, so the executor resolves as it
 * runs rather than deferring work past the return.
 */
async function openLocalDb(): Promise<SqliteDb> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require("better-sqlite3") as BetterSqlite3Ctor;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require("node:path") as typeof import("node:path");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require("node:fs") as typeof import("node:fs");
  const file = process.env.APP_DB_PATH || process.env.DB_PATH || path.join(process.cwd(), "data", "app.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  await applyDeclaration(async (sql) => {
    db.exec(sql);
  });
  await verifyDeclaredTables(async () =>
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
      (r) => r.name,
    ),
  );
  return db;
}

// ---------------------------------------------------------------------------
// D1 driver
// ---------------------------------------------------------------------------

interface D1Response<T = unknown> {
  results?: T[];
  meta: { changes: number };
}

interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(): Promise<T | null>;
  run<T = unknown>(): Promise<D1Response<T>>;
  all<T = unknown>(): Promise<D1Response<T>>;
}

interface D1Like {
  prepare(sql: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Response<T>[]>;
}

function d1Driver(d1: D1Like): Db {
  const toStmt = (s: DbStmt) => d1.prepare(s.sql).bind(...(s.params ?? []));
  return {
    async get<T>(sql: string, ...params: unknown[]): Promise<T | undefined> {
      return ((await d1.prepare(sql).bind(...params).first<T>()) as T | null) ?? undefined;
    },
    async all<T>(sql: string, ...params: unknown[]): Promise<T[]> {
      const res = await d1.prepare(sql).bind(...params).all<T>();
      return res.results ?? [];
    },
    async run(sql: string, ...params: unknown[]): Promise<DbRunResult> {
      const res = await d1.prepare(sql).bind(...params).run();
      return { changes: res.meta.changes };
    },
    async batch(stmts: DbStmt[]): Promise<DbRunResult[]> {
      const results = await d1.batch(stmts.map(toStmt));
      return results.map((r) => ({ changes: r.meta.changes }));
    },
  };
}

let d1SchemaReady: Promise<unknown> | null = null;

/**
 * Split a SQL script into executable statements.
 *
 * Comments MUST be stripped before splitting: a `--` comment whose prose
 * contains a semicolon otherwise splits the text mid-sentence and the tail
 * (ordinary English words) is handed to prepare() as SQL. That failed the
 * whole D1 schema batch, so every table after the offending comment was never
 * created. None of this project's DDL puts `--` inside a string literal.
 */
export function sqlStatements(sql: string): string[] {
  return sql
    .split("\n")
    .map((line) => {
      const comment = line.indexOf("--");
      return comment === -1 ? line : line.slice(0, comment);
    })
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Everything the schema module owns: the declared tables and columns, the
 * order changes are applied, and the check that the live database matches the
 * declaration. Both drivers run this same sequence.
 */

/** "Already applied", the only failure a boot may ignore. */
function isAlreadyApplied(e: unknown): boolean {
  const message = e instanceof Error ? e.message : String(e);
  return /duplicate column|already exists/i.test(message);
}

function reportFailed(sql: string, e: unknown): void {
  const message = e instanceof Error ? e.message : String(e);
  console.error("schema statement failed", { sql: sql.slice(0, 120), message });
}

/**
 * Apply the declaration, then the compatibility pass, tolerating only
 * "already applied".
 *
 * Sequential, never `Promise.all`: dependent DDL (create a table, then add a
 * column to it) has no order guarantee across separate requests. Not one batch
 * either: `ALTER TABLE ADD COLUMN` has no `IF NOT EXISTS` form, and a
 * duplicate-column error aborts an entire D1 batch, so tolerance has to be per
 * statement. See docs/research/sql-portability.md §4.
 *
 * Both drivers call this with their own executor. They used to carry a copy
 * each, and the copies drifted: the D1 one guarded its verification call and
 * the local one did not, so a failed check killed the local process's first
 * query instead of logging.
 */
async function applyDeclaration(run: (sql: string) => Promise<unknown>): Promise<void> {
  for (const sql of [...sqlStatements(SCHEMA), ...COMPATIBILITY_PASS]) {
    try {
      await run(sql);
    } catch (e) {
      if (!isAlreadyApplied(e)) reportFailed(sql, e);
    }
  }
}

/** Log the declared tables the live database is missing. Never throws. */
function reportMissingTables(live: readonly string[]): void {
  const seen = new Set(live);
  const missing = DECLARED_TABLES.filter((t) => !seen.has(t));
  if (missing.length > 0) {
    console.error("schema mismatch: declared tables missing from the database", { missing });
  }
}

/** Verify through an async table list (the D1 driver). Never throws. */
async function verifyDeclaredTables(listTables: () => Promise<string[]>): Promise<void> {
  try {
    reportMissingTables(await listTables());
  } catch (e) {
    console.error("schema mismatch check failed", { error: (e as Error).message });
  }
}

function ensureD1Schema(d1: D1Like): Promise<unknown> {
  // Idempotent (CREATE ... IF NOT EXISTS); runs once per isolate. Cheap on
  // cold start; a real migration workflow can replace this later.
  d1SchemaReady ??= (async () => {
    await applyDeclaration(async (sql) => d1.prepare(sql).run());
    await verifyDeclaredTables(async () => {
      const res = await d1
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all<{ name: string }>();
      return (res.results ?? []).map((r) => r.name);
    });
  })().catch((e) => {
    d1SchemaReady = null;
    throw e;
  });
  return d1SchemaReady;
}

/**
 * Ordered changes for databases that predate a column. Every one of these
 * columns is already in the declaration; this pass exists because
 * `CREATE TABLE IF NOT EXISTS` leaves an older table alone, and
 * `ALTER TABLE ADD COLUMN` is the only way to add a column to it.
 *
 * The username index stays here for the same reason: on a database that
 * predates the column it must run after the column exists, and an index
 * statement before its column fails. On a fresh database it is the only
 * declaration of that index.
 */
const COMPATIBILITY_PASS = [
  "ALTER TABLE purchases ADD COLUMN nonce TEXT",
  // The rail's settlement reference (CryptAPI uuid, BTCPay invoice id,
  // reconciliation ref). Separate from gateway_ref, which keeps the rail's
  // charge id so reconciliation can still poll it after settlement.
  "ALTER TABLE purchases ADD COLUMN settlement_ref TEXT",
  // Retired page-open billing clock (ADR-0001: billing is model time only).
  // No code writes or reads it; the column stays because the compatibility
  // pass can only add columns, and a drop would need its own migration step.
  "ALTER TABLE users ADD COLUMN open_billed_at INTEGER",
  // Profile picture as a small data URL (client resized to ≤128px).
  "ALTER TABLE users ADD COLUMN avatar TEXT",
  // Optional public username (unique among set values, case-insensitive).
  "ALTER TABLE users ADD COLUMN username TEXT",
  // Uniqueness is enforced only for non-NULL usernames.
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username) WHERE username IS NOT NULL",
  // Provider profile picture URL captured at link time (avatar fallback).
  "ALTER TABLE linked_accounts ADD COLUMN provider_picture TEXT",
  "ALTER TABLE chat_locks ADD COLUMN token TEXT NOT NULL DEFAULT ''",
];

async function getD1(): Promise<D1Like | null> {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    // SAFETY: getCloudflareContext returns the Worker runtime context whose env
    // shape is only known at runtime; we only probe for an optional DB binding
    // and fall back to the local driver when absent.
    const d1 = (getCloudflareContext() as unknown as { env: { DB?: D1Like } }).env?.DB;
    return d1 ?? null;
  } catch {
    // No Cloudflare context (plain `next dev`, vitest): use the local driver.
    return null;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

let localDb: Promise<SqliteDb> | null = null;

/** Returns the DB driver for the current runtime: D1 in Workers, SQLite locally. */
export async function getDb(): Promise<Db> {
  const d1 = await getD1();
  if (d1) {
    await ensureD1Schema(d1);
    return d1Driver(d1);
  }
  localDb ??= openLocalDb().catch((e) => {
    // A failed open must not poison the memo: the next request retries.
    localDb = null;
    throw e;
  });
  return localDriver(await localDb);
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  balance_seconds INTEGER NOT NULL DEFAULT 0 CHECK (balance_seconds >= 0),
  -- Retired page-open billing clock (ADR-0001). Kept so databases that have
  -- it continue to match the declaration; nothing reads or writes it.
  open_billed_at INTEGER,
  avatar TEXT,
  username TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS purchases (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  gateway_ref TEXT,
  settlement_ref TEXT,
  coin TEXT NOT NULL,
  address_in TEXT,
  seconds INTEGER NOT NULL,
  amount_usd_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','expired','underpaid')),
  created_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  nonce TEXT
);

CREATE TABLE IF NOT EXISTS credit_txns (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  delta_seconds INTEGER NOT NULL,
  reason TEXT NOT NULL,
  ref TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(id),
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content TEXT NOT NULL,
  billed_seconds INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_txns_user ON credit_txns(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_purchases_user ON purchases(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id, created_at);

CREATE TABLE IF NOT EXISTS chat_locks (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  -- Opaque owner token: only the stream that acquired the lock may extend or
  -- release it. A superseded holder's write matches nothing.
  token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- OAuth identities linked to a profile (from /chat profile settings). The
-- (provider, provider_account_id) unique index keeps one provider identity
-- bound to at most one local user.
CREATE TABLE IF NOT EXISTS linked_accounts (
  user_id TEXT NOT NULL REFERENCES users(id),
  provider TEXT NOT NULL CHECK (provider IN ('google','github')),
  provider_account_id TEXT NOT NULL,
  provider_email TEXT,
  provider_picture TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, provider)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_linked_provider_account ON linked_accounts(provider, provider_account_id);
`;

const CREATE_TABLE = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)/i;

/**
 * Tables this application requires, read off the declaration. A boot compares
 * this list with the live database; adding a table to SCHEMA is the whole
 * change, because the declaration is the only list.
 */
export const DECLARED_TABLES: readonly string[] = sqlStatements(SCHEMA)
  .map((sql) => CREATE_TABLE.exec(sql)?.[1])
  .filter((name): name is string => name !== undefined);

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}
