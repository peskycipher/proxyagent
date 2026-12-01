import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";

const { authMock } = vi.hoisted(() => ({ authMock: vi.fn() }));
vi.mock("@/auth", () => ({ auth: authMock }));

const TMP = path.join(process.cwd(), "data", "test-presence.db");

async function fresh() {
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  process.env.APP_DB_PATH = TMP;
  const dbMod = await import("@/lib/db");
  const creditsMod = await import("@/lib/credits");
  const usersMod = await import("@/lib/users");
  const presenceMod = await import("@/lib/chat/chat-presence");
  return {
    db: await dbMod.getDb(),
    ...creditsMod,
    ...usersMod,
    ...presenceMod,
  };
}

afterEach(() => {
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  delete process.env.APP_DB_PATH;
  void import.meta;
});

describe("chat-presence", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("first tick seeds the clock and bills nothing", async () => {
    const m = await fresh();
    const uid = await m.createUser("p1@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    const bal = await m.openTick(uid, 1000);
    expect(bal).toBe(100);
    const row = (await m.db.get(
      "SELECT open_billed_at FROM users WHERE id = ?",
      uid,
    ))!;
    expect(row.open_billed_at).toBe(1000);
  });

  it("ticks debit elapsed wall-clock seconds, rounded up, min 1", async () => {
    const m = await fresh();
    const uid = await m.createUser("p2@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    await m.openTick(uid, 1000);
    expect(await m.openTick(uid, 11_000)).toBe(90); // 10_000ms → 10s
    expect(await m.openTick(uid, 11_400)).toBe(89); // 400ms → ceil = 1s
  });

  it("zero elapsed bills nothing", async () => {
    const m = await fresh();
    const uid = await m.createUser("p3@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    await m.openTick(uid, 1000);
    expect(await m.openTick(uid, 1000)).toBe(100);
  });

  it("catch-up elapsed is capped at 60s per tick", async () => {
    const m = await fresh();
    const uid = await m.createUser("p4@example.com", "password123");
    await m.credit(uid, 10_000, "purchase:t");
    await m.openTick(uid, 1000);
    const bal = await m.openTick(uid, 1000 + 200_000); // 200s away
    expect(bal).toBe(10_000 - 60);
    // clock advanced: next tick bills only the fresh window
    const bal2 = await m.openTick(uid, 1000 + 200_000 + 5_000);
    expect(bal2).toBe(bal - 5);
  });

  it("concurrent ticks bill the same window exactly once", async () => {
    const m = await fresh();
    const uid = await m.createUser("p7@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    await m.openTick(uid, 1000);
    // Two heartbeats racing on the same window (client retry/double-fire):
    // only one may debit; the loser must not charge the user again.
    const [a, b] = await Promise.all([
      m.openTick(uid, 11_000),
      m.openTick(uid, 11_000),
    ]);
    expect(Math.min(a, b)).toBe(90); // exactly one tick billed 10s
    const openDebits = (await m.txnsFor(uid)).filter(
      (t) => t.reason === "chat-open",
    );
    expect(openDebits).toHaveLength(1);
    // Clock advanced to 11_000: a later tick bills only the fresh window.
    expect(await m.openTick(uid, 12_000)).toBe(89);
  });

  it("insufficient balance throws and does not advance the clock", async () => {
    const m = await fresh();
    const uid = await m.createUser("p4@example.com", "password123");
    await m.credit(uid, 5, "purchase:t");
    await m.openTick(uid, 1000);
    await expect(m.openTick(uid, 1000 + 30_000)).rejects.toThrow(
      /insufficient/i,
    );
    const row = (await m.db.get(
      "SELECT open_billed_at FROM users WHERE id = ?",
      uid,
    ))!;
    expect(row.open_billed_at).toBe(1000);
  });

  it("no debit and no clock advance while a stream is active", async () => {
    const m = await fresh();
    const uid = await m.createUser("p5@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    await m.openTick(uid, 1000);
    m.pauseStream(uid);
    expect(m.streamActive(uid)).toBe(true);
    expect(await m.openTick(uid, 61_000)).toBe(100); // 60s passed, nothing billed
    const row = (await m.db.get(
      "SELECT open_billed_at FROM users WHERE id = ?",
      uid,
    ))!;
    expect(row.open_billed_at).toBe(1000);
  });

  it("resumeStream jumps the clock to now so stream time is not double-billed", async () => {
    const m = await fresh();
    const uid = await m.createUser("p6@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    await m.openTick(uid, 1000);
    m.pauseStream(uid);
    await m.openTick(uid, 61_000); // paused: no bill, clock frozen at 1000
    await m.resumeStream(uid, 65_000);
    expect(m.streamActive(uid)).toBe(false);
    const bal = await m.openTick(uid, 70_000);
    expect(bal).toBe(100 - 5); // bills only the post-stream window
  });
});
describe("chat-presence API route", () => {
  it("answers 401 for an anonymous caller", async () => {
    await fresh();
    authMock.mockResolvedValueOnce(null);
    const { POST } = await import("@/app/api/chat-presence/route");
    const res = await POST();
    expect(res.status).toBe(401);
  });

  it("bills the elapsed window from the server clock and returns the balance", async () => {
    const m = await fresh();
    const uid = await m.createUser("p7@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    await m.db.run("UPDATE users SET open_billed_at = ? WHERE id = ?", Date.now() - 30_000, uid);

    authMock.mockResolvedValueOnce({ user: { id: uid } });
    const { POST } = await import("@/app/api/chat-presence/route");
    const res = await POST();
    const body = (await res.json()) as { balanceSeconds: number };

    expect(res.status).toBe(200);
    expect(body.balanceSeconds).toBeGreaterThan(65); // ~30s billed, allow scheduling slack
    expect(body.balanceSeconds).toBeLessThan(100);
  });

  it("answers 402 with a zero balance when the account cannot pay for the window", async () => {
    const m = await fresh();
    const uid = await m.createUser("p8@example.com", "password123");
    await m.credit(uid, 5, "purchase:t");
    await m.db.run("UPDATE users SET open_billed_at = ? WHERE id = ?", Date.now() - 30_000, uid);

    authMock.mockResolvedValueOnce({ user: { id: uid } });
    const { POST } = await import("@/app/api/chat-presence/route");
    const res = await POST();
    const body = (await res.json()) as { balanceSeconds: number };

    expect(res.status).toBe(402);
    expect(body.balanceSeconds).toBe(0);
  });
});
