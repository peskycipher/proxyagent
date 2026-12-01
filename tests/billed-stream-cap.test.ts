import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";

const TMP = path.join(process.cwd(), "data", "test-billed-cap.db");
async function fresh() {
  vi.resetModules();
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  process.env.APP_DB_PATH = TMP;
  const dbMod = await import("@/lib/db");
  const usersMod = await import("@/lib/users");
  const creditsMod = await import("@/lib/credits");
  const lockMod = await import("@/lib/chat/chat-lock");
  const mod = await import("@/lib/chat/billed-stream");
  return { db: await dbMod.getDb(), ...usersMod, ...creditsMod, ...lockMod, ...mod };
}
afterEach(() => { vi.useRealTimers(); if (fs.existsSync(TMP)) fs.rmSync(TMP); delete process.env.APP_DB_PATH; });
beforeEach(() => vi.resetModules());

describe("stop-loss billing cap", () => {
  it("bills at most the starting balance, so teardown still runs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const m = await fresh();
    const uid = await m.createUser("cap@example.com", "password123");
    await m.credit(uid, 1, "purchase:t");
    const lease = (await m.acquireChatLock(uid))!;
    const bs = new m.BilledStream({ source: "chat", userId: uid, chatId: "chat_c", balance: 1, debitRef: "chat:c", lease });
    bs.startMetering();
    vi.advanceTimersByTime(1_500); // meter rounds to 2, balance is 1
    const seen: number[] = [];
    await bs.cleanup((billed) => void seen.push(billed));
    expect(seen).toEqual([1]);            // finalize ran, capped
    expect(await m.balanceSeconds(uid)).toBe(0); // never overdrawn
    expect(await m.acquireChatLock(uid)).not.toBeNull();
  });
});
