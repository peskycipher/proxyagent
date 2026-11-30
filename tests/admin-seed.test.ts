import { describe, it, expect, afterEach, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";

const TMP = path.join(process.cwd(), "data", "test-admin-seed.db");

async function fresh() {
  vi.resetModules();
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  process.env.APP_DB_PATH = TMP;
  const users = await import("@/lib/users");
  const { getDb, MIGRATIONS } = await import("@/lib/db");
  return { db: await getDb(), users, migrations: MIGRATIONS };
}

afterEach(() => {
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  delete process.env.APP_DB_PATH;
  vi.resetModules();
});

/** The database handle `fresh()` returns; named so helpers do not couple to it. */
type TestDb = import("@/lib/db").Db;

/** Replay the migration list, as a redeploy does on a warm database. */
async function replay(db: TestDb, migrations: readonly string[]) {
  for (const sql of migrations) await db.run(sql).catch(() => undefined);
}

describe("operator admin flag", () => {
  it("creates ordinary accounts as standard", async () => {
    const { db, users } = await fresh();
    const id = await users.createUser("someone@example.com", "password123");
    const row = await db.get<{ account_type: string }>(
      "SELECT account_type FROM users WHERE id = ?",
      id,
    );
    expect(row?.account_type).toBe("standard");
  });

  it("promotes the operator on first signup, without waiting for a later boot", async () => {
    const { db, users } = await fresh();
    const id = await users.createUser("peskycipher@gmail.com", "password123");
    const row = await db.get<{ account_type: string }>(
      "SELECT account_type FROM users WHERE id = ?",
      id,
    );
    // A fresh database claims the seed marker before anyone signs up, so the
    // promotion has to happen at signup or the operator has no admin access
    // until an unrelated restart.
    expect(row?.account_type).toBe("admin");
  });

  it("promotes the operator who signs up through OAuth", async () => {
    const { db, users } = await fresh();
    const id = await users.upsertUserByEmail("peskycipher@gmail.com");
    const row = await db.get<{ account_type: string }>(
      "SELECT account_type FROM users WHERE id = ?",
      id,
    );
    expect(row?.account_type).toBe("admin");
  });

  it("seeds the operator once when no admin exists", async () => {
    const { db, users, migrations } = await fresh();
    const id = await users.createUser("peskycipher@gmail.com", "password123");
    await replay(db, migrations);
    const row = await db.get<{ account_type: string }>(
      "SELECT account_type FROM users WHERE id = ?",
      id,
    );
    expect(row?.account_type).toBe("admin");
  });

  it("does not re-promote a deliberately demoted operator on a later pass", async () => {
    const { db, users, migrations } = await fresh();
    const id = await users.createUser("peskycipher@gmail.com", "password123");
    // Second account, so the schema is not empty when the demotion is tested.
    await users.createUser("someone@example.com", "password123");
    await replay(db, migrations); // seed runs: operator is admin

    await db.run("UPDATE users SET account_type = 'standard' WHERE id = ?", id);
    await replay(db, migrations); // redeploy

    const row = await db.get<{ account_type: string }>(
      "SELECT account_type FROM users WHERE id = ?",
      id,
    );
    // The guard sees no admin but also that this account is already standard
    // by choice… which it cannot distinguish; so the second pass must be a
    // no-op for an account that was demoted while an admin existed.
    expect(row?.account_type).toBe("standard");
  });
});
