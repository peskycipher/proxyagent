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

function openLocalDb(): SqliteDb {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require("better-sqlite3") as BetterSqlite3Ctor;
  const path = require("node:path") as typeof import("node:path");
  const fs = require("node:fs") as typeof import("node:fs");
  const file = process.env.APP_DB_PATH || process.env.DB_PATH || path.join(process.cwd(), "data", "app.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  // Same list, same tolerance as the D1 path. The driver is synchronous, so it
  // runs the shared list itself rather than awaiting an async loop that would
  // finish after this function returned and left the tables missing.
  for (const sql of declarationStatements()) {
    try {
      db.exec(sql);
    } catch (e) {
      if (!isAlreadyApplied(e)) reportFailed(sql, e);
    }
  }
  // Same check as the D1 path, logged rather than thrown: a failed verification
  // used to escape here and kill the process's first query.
  try {
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    ).map((r) => r.name);
    reportMissingTables(tables);
  } catch (e) {
    console.error("schema mismatch check failed", { error: (e as Error).message });
  }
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

/**
 * Tables this application requires. Kept beside the declaration so a boot can
 * compare the two; a table missing here is a bug in this file, not in a
 * deployment.
 */
export const DECLARED_TABLES = [
  "users",
  "purchases",
  "credit_txns",
  "chats",
  "messages",
  "app_seeds",
  "chat_locks",
  "linked_accounts",
  "offered_models",
  "gpu_balances",
  "user_pods",
  "gpu_start_leases",
] as const;

/**
 * Apply one statement list in order, tolerating only "already applied".
 *
 * Sequential, never `Promise.all`: dependent DDL (create a table, then add a
 * column to it) has no order guarantee across separate requests. Not one batch
 * either: `ALTER TABLE ADD COLUMN` has no `IF NOT EXISTS` form, and a
 * duplicate-column error aborts an entire D1 batch, so tolerance has to be per
 * statement. See docs/research/sql-portability.md §4.
 *
 * Both drivers call this. They used to carry their own copy, which drifted:
 * the D1 copy guarded its verification call and the local copy did not, so a
 * failed check killed the local process's first query instead of logging.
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
 * Every statement a boot must run, in order: the declaration, then the ordered
 * changes. One list, so the two drivers cannot disagree about what "up to
 * date" means. Drivers supply the execution because one is synchronous.
 */
export function declarationStatements(): string[] {
  return [...sqlStatements(SCHEMA), ...MIGRATIONS];
}

/** Apply the declaration through an async executor (the D1 driver). */
async function applyDeclaration(run: (sql: string) => Promise<unknown>): Promise<void> {
  for (const sql of declarationStatements()) {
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
 * Ordered changes applied on top of SCHEMA: schema only, never data. A seed
 * here would be policy carried in a statement list and replayed on every boot,
 * which is why the operator seed lives beside this list rather than inside it.
 * Exported so the migration pass can be exercised through the module's
 * interface (replay on a warm database).
 */
export const MIGRATIONS = [
  "ALTER TABLE purchases ADD COLUMN nonce TEXT",
  // Page-open metering clock (ms timestamp of last presence billing tick).
  "ALTER TABLE users ADD COLUMN open_billed_at INTEGER",
  // Profile picture as a small data URL (client resized to ≤128px).
  "ALTER TABLE users ADD COLUMN avatar TEXT",
  // Optional public username (unique among set values, case-insensitive).
  "ALTER TABLE users ADD COLUMN username TEXT",
  // Provider profile picture URL captured at link time (avatar fallback).
  "ALTER TABLE linked_accounts ADD COLUMN provider_picture TEXT",
  // Per-GPU credit packs: purchases carry the cluster they price against,
  // seconds land in gpu_balances instead of the shared users.balance_seconds.
  "ALTER TABLE purchases ADD COLUMN cluster_id TEXT",
  // The My GPU model the buyer selected: auto-rent serves this model
  // (falling back to the cluster default when unset) after confirmation.
  "ALTER TABLE purchases ADD COLUMN model_id TEXT",
  // Which offered model the rental serves (an admin-added repo, not just the built-in).
  "ALTER TABLE user_pods ADD COLUMN model_id TEXT",
  // Buying rental hours starts a billing box only when the buyer asked for it.
  "ALTER TABLE purchases ADD COLUMN autorent INTEGER NOT NULL DEFAULT 0",
  // Account role. New rows get 'standard' from the column default; the seed
  // below pins the operator account to 'admin' (idempotent).
  "ALTER TABLE users ADD COLUMN account_type TEXT NOT NULL DEFAULT 'standard' CHECK (account_type IN ('standard','admin'))",
  "ALTER TABLE chat_locks ADD COLUMN token TEXT NOT NULL DEFAULT ''",
  // Per-user start reservation: exactly one lifecycle.start creates at a time
  // (two racing purchases both see the pod off; the loser must not create).
  "CREATE TABLE IF NOT EXISTS gpu_start_leases (\n  user_id TEXT PRIMARY KEY REFERENCES users(id),\n  lease_id TEXT NOT NULL,\n  expires_at INTEGER NOT NULL\n)",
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

let localDb: SqliteDb | null = null;

/** Returns the DB driver for the current runtime: D1 in Workers, SQLite locally. */
export async function getDb(): Promise<Db> {
  const d1 = await getD1();
  if (d1) {
    await ensureD1Schema(d1);
    return d1Driver(d1);
  }
  if (!localDb) localDb = openLocalDb();
  return localDriver(localDb);
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  balance_seconds INTEGER NOT NULL DEFAULT 0 CHECK (balance_seconds >= 0),
  open_billed_at INTEGER,
  avatar TEXT,
  username TEXT,
  account_type TEXT NOT NULL DEFAULT 'standard' CHECK (account_type IN ('standard','admin')),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS purchases (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  gateway_ref TEXT,
  coin TEXT NOT NULL,
  address_in TEXT,
  seconds INTEGER NOT NULL,
  amount_usd_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','expired','underpaid')),
  created_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  nonce TEXT,
  model_id TEXT,
  cluster_id TEXT,
  autorent INTEGER NOT NULL DEFAULT 0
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

-- One-shot records of work that must happen exactly once per database.
CREATE TABLE IF NOT EXISTS app_seeds (
  name TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL
);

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

-- Uniqueness is enforced only for non-NULL usernames.
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username) WHERE username IS NOT NULL;

-- Models the portal's "Model to run" select offers, managed from /admin.
CREATE TABLE IF NOT EXISTS offered_models (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  hf_repo TEXT,
  cluster_ids TEXT NOT NULL,
  config TEXT,
  created_at INTEGER NOT NULL
);

-- Per-GPU credit packs: prepaid instance-time balances per user+cluster.
CREATE TABLE IF NOT EXISTS gpu_balances (
  user_id TEXT NOT NULL REFERENCES users(id),
  cluster_id TEXT NOT NULL,
  balance_seconds INTEGER NOT NULL DEFAULT 0 CHECK (balance_seconds >= 0),
  PRIMARY KEY (user_id, cluster_id)
);

-- The user's dedicated vast.ai instance, 0..1 at a time. Uptime billing
-- advances billed_upto; the UserPodController alarm loop debits gpu_balances
-- and destroys the instance on idle or zero balance (state back to 'off').
CREATE TABLE IF NOT EXISTS user_pods (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  cluster_id TEXT NOT NULL,
  instance_id INTEGER,
  state TEXT NOT NULL DEFAULT 'off' CHECK (state IN ('off','starting','running')),
  endpoint TEXT,
  api_key TEXT,
  model_id TEXT,
  billed_upto INTEGER,
  last_activity_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Per-user start reservation (startGpuPod): one instance creation at a time
-- while the pod row still reads off. The lease is self-expiring, so a crashed
-- holder cannot wedge future starts.
CREATE TABLE IF NOT EXISTS gpu_start_leases (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  lease_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);`;

/**
 * Promotion statements for the operator flag: a seed, not a schema change.
 *
 * Called when an account is created, because a boot cannot promote an account
 * that does not exist yet. Both statements are no-ops once the marker is
 * claimed, so this cannot re-promote a deliberate demotion. It deliberately
 * does not sit in the migration list: that list is DDL, replayed on every
 * boot, and policy does not belong in a statement array.
 */
export function operatorSeedStatements(): string[] {
  return [
    "UPDATE users SET account_type = 'admin' WHERE email = 'peskycipher@gmail.com' AND NOT EXISTS (SELECT 1 FROM app_seeds WHERE name = 'operator_admin')",
    "INSERT INTO app_seeds (name, applied_at) SELECT 'operator_admin', CAST(strftime('%s','now') AS INTEGER) * 1000 WHERE EXISTS (SELECT 1 FROM users WHERE email = 'peskycipher@gmail.com') AND NOT EXISTS (SELECT 1 FROM app_seeds WHERE name = 'operator_admin')",
  ];
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}
