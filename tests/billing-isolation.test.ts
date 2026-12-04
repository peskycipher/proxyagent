import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";

/**
 * The defect this pins: the page heartbeat used to freeze a clock held in
 * per-isolate memory, while the lock proving a stream was running lived in
 * D1. A heartbeat served by another isolate billed the same seconds the
 * stream billed.
 *
 * With model-time-only billing (ADR-0001) there is one clock and nothing to
 * freeze, so the rule is: however many module graphs beat the presence
 * endpoint while a stream runs, the account is charged exactly what the
 * stream's own clock accrued. Two module graphs here share one database
 * file, which is what two Worker isolates do in production.
 */

const { authMock } = vi.hoisted(() => ({ authMock: vi.fn() }));
vi.mock("@/auth", () => ({ auth: authMock }));

const TMP = path.join(process.cwd(), "data", "test-billing-isolation.db");

/** One isolate: a fresh module graph over the shared database. */
async function boot() {
  vi.resetModules();
  const dbMod = await import("@/lib/db");
  return await dbMod.getDb();
}

beforeEach(() => {
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  process.env.APP_DB_PATH = TMP;
  authMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  delete process.env.APP_DB_PATH;
  vi.resetModules();
});

describe("billing across isolates", () => {
  it("the stream's clock is the only charge, however many heartbeats arrive elsewhere", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);

    // Isolate A: the account and the stream.
    await boot();
    const { createUser } = await import("@/lib/users");
    const uid = await createUser("iso1@example.com", "password123");
    const { credit, balanceSeconds } = await import("@/lib/credits");
    await credit(uid, 100, "purchase:t");

    const { acquireChatLock } = await import("@/lib/chat/chat-lock");
    const { BilledStream } = await import("@/lib/chat/billed-stream");
    const lease = (await acquireChatLock(uid))!;
    const bs = new BilledStream({
      source: "chat",
      userId: uid,
      chatId: "chat_iso",
      balance: 100,
      debitRef: "chat:iso",
      lease,
    });
    bs.startMetering();

    // Isolate B: a separate module graph serving the heartbeat. Before
    // ADR-0001 each beat billed the same seconds a second time, because the
    // freeze flag lived in isolate A's memory.
    authMock.mockResolvedValue({ user: { id: uid } });
    const { POST } = await (async () => {
      vi.resetModules();
      return import("@/app/api/chat-presence/route");
    })();

    for (let beat = 0; beat < 6; beat++) {
      vi.advanceTimersByTime(10_000);
      const res = await POST();
      expect(res.status).toBe(200);
    }

    // Back on isolate A: only the stream's own 60 seconds are billed.
    const finalizes: number[] = [];
    await bs.cleanup((billed) => void finalizes.push(billed));
    expect(finalizes).toEqual([60]);
    expect(await balanceSeconds(uid)).toBe(40);
  });

  it("a heartbeat during a stream writes no ledger row", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);

    await boot();
    const { createUser } = await import("@/lib/users");
    const uid = await createUser("iso2@example.com", "password123");
    const { credit, txnsFor } = await import("@/lib/credits");
    await credit(uid, 50, "purchase:t");

    authMock.mockResolvedValue({ user: { id: uid } });
    const { POST } = await import("@/app/api/chat-presence/route");
    const before = await txnsFor(uid);

    vi.advanceTimersByTime(60_000);
    const res = await POST();

    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ balanceSeconds: 50 });
    expect(await txnsFor(uid)).toHaveLength(before.length); // no row written
  });
});
