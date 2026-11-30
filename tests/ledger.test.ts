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

const ACCOUNT = { kind: "account" } as const;
const pack = (clusterId: string) => ({ kind: "pack", clusterId }) as const;

describe("credit ledger", () => {
  it("moves account and pack balances through one interface", async () => {
    const { createUser, ledger } = await fresh();
    const uid = await createUser("led1@example.com", "password123");

    await ledger.credit(uid, ACCOUNT, 100, "purchase:t");
    await ledger.credit(uid, pack("rtx4090x4"), 50, "gpu_purchase", "gpu:x");

    expect(await ledger.balanceOf(uid, ACCOUNT)).toBe(100);
    expect(await ledger.balanceOf(uid, pack("rtx4090x4"))).toBe(50);
    // A cluster with no pack reads as zero, not an error.
    expect(await ledger.balanceOf(uid, pack("h100sxmx1"))).toBe(0);
  });

  it("refuses an unaffordable debit and writes no ledger row", async () => {
    const { db, createUser, ledger } = await fresh();
    const uid = await createUser("led2@example.com", "password123");
    await ledger.credit(uid, ACCOUNT, 10, "purchase:t");
    const before = await db.all("SELECT * FROM credit_txns WHERE user_id = ?", uid);

    await expect(ledger.debit(uid, ACCOUNT, 11, "chat:m")).rejects.toThrow(/insufficient/i);

    expect(await ledger.balanceOf(uid, ACCOUNT)).toBe(10);
    expect(await db.all("SELECT * FROM credit_txns WHERE user_id = ?", uid)).toHaveLength(before.length);
  });

  it("keeps balance and ledger row in step for both kinds", async () => {
    const { db, createUser, ledger } = await fresh();
    const uid = await createUser("led3@example.com", "password123");
    await ledger.credit(uid, ACCOUNT, 30, "purchase:t");
    await ledger.debit(uid, ACCOUNT, 12, "chat:m");
    await ledger.credit(uid, pack("rtx4090x4"), 60, "gpu_purchase", "gpu:y");
    await ledger.debit(uid, pack("rtx4090x4"), 25, "gpu_uptime");

    expect(await ledger.balanceOf(uid, ACCOUNT)).toBe(18);
    expect(await ledger.balanceOf(uid, pack("rtx4090x4"))).toBe(35);

    // The audit ledger sums to the balance for each kind: the invariant the
    // three former copies each tried to hold on their own.
    const rows = await db.all<{ delta_seconds: number; reason: string }>(
      "SELECT delta_seconds, reason FROM credit_txns WHERE user_id = ?",
      uid,
    );
    const accountSum = rows.filter((r) => !r.reason.startsWith("gpu_")).reduce((n, r) => n + r.delta_seconds, 0);
    const packSum = rows.filter((r) => r.reason.startsWith("gpu_")).reduce((n, r) => n + r.delta_seconds, 0);
    expect(accountSum).toBe(18);
    expect(packSum).toBe(35);
  });

  it("exposes statements a caller can compose into its own batch", async () => {
    const { db, createUser, ledger } = await fresh();
    const uid = await createUser("led4@example.com", "password123");
    // This is how purchase confirmation uses the ledger: its own transaction.
    const stmts = ledger.creditStatements(uid, ACCOUNT, 44, "purchase:p1", "uuid");
    await db.batch(stmts.map((s) => ({ sql: s.sql, params: s.params })));
    expect(await ledger.balanceOf(uid, ACCOUNT)).toBe(44);
  });
});
