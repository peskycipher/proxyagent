import { describe, it, expect, afterEach, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";

const TMP = path.join(process.cwd(), "data", "test-ledger.db");

async function fresh() {
  vi.resetModules();
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  process.env.APP_DB_PATH = TMP;
  const { getDb } = await import("@/lib/db");
  const { createUser } = await import("@/lib/users");
  const ledger = await import("@/lib/ledger");
  return { db: await getDb(), createUser, ledger };
}

afterEach(() => {
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  delete process.env.APP_DB_PATH;
  vi.resetModules();
});

describe("credit ledger", () => {
  it("credits and debits one account balance", async () => {
    const { createUser, ledger } = await fresh();
    const uid = await createUser("led1@example.com", "password123");

    await ledger.credit(uid, 100, "purchase:t");
    await ledger.credit(uid, 50, "purchase:u");

    expect(await ledger.balanceOf(uid)).toBe(150);
  });

  it("refuses an unaffordable debit and writes no ledger row", async () => {
    const { db, createUser, ledger } = await fresh();
    const uid = await createUser("led2@example.com", "password123");
    await ledger.credit(uid, 10, "purchase:t");
    const before = await db.all("SELECT * FROM credit_txns WHERE user_id = ?", uid);

    await expect(ledger.debit(uid, 11, "chat:m")).rejects.toThrow(/insufficient/i);

    expect(await ledger.balanceOf(uid)).toBe(10);
    expect(await db.all("SELECT * FROM credit_txns WHERE user_id = ?", uid)).toHaveLength(before.length);
  });

  it("keeps balance and ledger row in step", async () => {
    const { db, createUser, ledger } = await fresh();
    const uid = await createUser("led3@example.com", "password123");
    await ledger.credit(uid, 30, "purchase:t");
    await ledger.debit(uid, 12, "chat:m");

    expect(await ledger.balanceOf(uid)).toBe(18);

    // The audit ledger sums to the balance: the invariant the three former
    // copies each tried to hold on their own.
    const rows = await db.all<{ delta_seconds: number }>(
      "SELECT delta_seconds FROM credit_txns WHERE user_id = ?",
      uid,
    );
    expect(rows.reduce((n, r) => n + r.delta_seconds, 0)).toBe(18);
  });

  it("exposes statements a caller can compose into its own batch", async () => {
    const { db, createUser, ledger } = await fresh();
    const uid = await createUser("led4@example.com", "password123");
    // This is how purchase confirmation uses the ledger: its own transaction.
    const stmts = ledger.creditStatements(uid, 44, "purchase:p1", "uuid");
    await db.batch(stmts.map((s) => ({ sql: s.sql, params: s.params })));
    expect(await ledger.balanceOf(uid)).toBe(44);
  });
});
