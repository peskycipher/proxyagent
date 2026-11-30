import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";

const TMP = path.join(process.cwd(), "data", "test-billed-stream.db");

async function fresh() {
  vi.resetModules();
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  process.env.APP_DB_PATH = TMP;
  const dbMod = await import("@/lib/db");
  const usersMod = await import("@/lib/users");
  const creditsMod = await import("@/lib/credits");
  const lockMod = await import("@/lib/chat/chat-lock");
  const presenceMod = await import("@/lib/chat/chat-presence");
  const mod = await import("@/lib/chat/billed-stream");
  return { db: await dbMod.getDb(), ...usersMod, ...creditsMod, ...lockMod, ...presenceMod, ...mod };
}

afterEach(() => {
  vi.useRealTimers();
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  delete process.env.APP_DB_PATH;
  vi.resetModules();
});

beforeEach(() => {
  vi.resetModules();
});

describe("billedStreamGate", () => {
  const refused = (g: unknown): g is Response => g instanceof Response;
  it("refuses a second stream while the chat lock is held", async () => {
    const m = await fresh();
    const uid = await m.createUser("bs1@example.com", "password123");
    await m.acquireChatLock(uid); // other holder
    const res = await m.billedStreamGate("chat", uid, null);
    expect(res && refused(res) && res.status).toBe(429);
  });

  it("refuses an account with no credited seconds", async () => {
    const m = await fresh();
    const uid = await m.createUser("bs2@example.com", "password123");
    const res = await m.billedStreamGate("llamaproxy", uid, null);
    expect(res && refused(res) && res.status).toBe(402);
  });

  it("holds the lock and allows a funded account through", async () => {
    const m = await fresh();
    const uid = await m.createUser("bs3@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    const g = await m.billedStreamGate("chat", uid, null);
    expect(!refused(g) && g.balance).toBe(100);
    expect(await m.acquireChatLock(uid)).toBeNull(); // gate holds the lock
  });

  it("gates a rental on its pack, not on the empty shared account", async () => {
    // The rental target carries the balance that pays for the box. A user with
    // a funded pack and nothing on their account must be admitted: gating on
    // the account was the silent failure the optional parameter allowed.
    const m = await fresh();
    const uid = await m.createUser("bs4@example.com", "password123");
    const target = {
      base: "http://10.0.0.1:8080",
      apiKey: "k",
      model: "served",
      balanceSeconds: 900,
      clusterId: "rtx4090x4",
    };
    const g = await m.billedStreamGate("chat", uid, target);
    expect(refused(g)).toBe(false);
    // The stream's stop-loss cap must be the balance that funds it.
    expect(!refused(g) && g.balance).toBe(900);
  });

  it("refuses a rental whose pack is empty, whatever the account holds", async () => {
    const m = await fresh();
    const uid = await m.createUser("bs5@example.com", "password123");
    await m.credit(uid, 500, "purchase:t");
    const target = {
      base: "http://10.0.0.1:8080",
      apiKey: "k",
      model: "served",
      balanceSeconds: 0,
      clusterId: "rtx4090x4",
    };
    const g = await m.billedStreamGate("chat", uid, target);
    expect(g && refused(g) && g.status).toBe(402);
  });
});

describe("BilledStream cleanup", () => {
  it("bills metered time once, resumes the page clock, releases the lock", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const m = await fresh();
    const uid = await m.createUser("bs4@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    const lease = (await m.acquireChatLock(uid))!;
    const bs = new m.BilledStream({ source: "chat", userId: uid, chatId: "chat_t", balance: 100, debitRef: "chat:t", lease });
    bs.startMetering();
    vi.advanceTimersByTime(10_000);
    const finalizes: number[] = [];
    await bs.cleanup((billed) => void finalizes.push(billed));
    expect(finalizes).toEqual([10]); // ceil(10s)
    expect(await m.balanceSeconds(uid)).toBe(90);
    const open = (await m.db.get<{ open_billed_at: number }>(
      "SELECT open_billed_at FROM users WHERE id = ?", uid))!;
    expect(open.open_billed_at).toBe(1_010_000); // page clock unfrozen at now()
    expect(await m.acquireChatLock(uid)).not.toBeNull(); // lock released
    // idempotent: second cleanup neither bills nor finalizes
    await bs.cleanup((billed) => void finalizes.push(billed));
    expect(finalizes).toEqual([10]);
    expect(await m.balanceSeconds(uid)).toBe(90);
  });

  it("no meter → zero billing, teardown still releases the lock", async () => {
    const m = await fresh();
    const uid = await m.createUser("bs5@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    const lease = (await m.acquireChatLock(uid))!;
    const bs = new m.BilledStream({ source: "chat", userId: uid, chatId: "chat_t", balance: 100, debitRef: "chat:t", lease });
    let billedSeen: number[] = [];
    await bs.cleanup((billed) => void billedSeen.push(billed));
    expect(billedSeen).toEqual([0]);
    expect(await m.balanceSeconds(uid)).toBe(100);
    expect(await m.acquireChatLock(uid)).not.toBeNull();
  });

  it("stop-loss aborts when usage outlives the starting balance", async () => {
    vi.useFakeTimers();
    const m = await fresh();
    const uid = await m.createUser("bs6@example.com", "password123");
    const lease = (await m.acquireChatLock(uid))!;
    const bs = new m.BilledStream({ source: "llamaproxy", userId: uid, chatId: "chat_t", balance: 3, debitRef: "llamaproxy:t", lease });
    expect(bs.aborter.signal.aborted).toBe(false);
    vi.advanceTimersByTime(3_000);
    expect(bs.aborter.signal.aborted).toBe(true);
  });
});
describe("openBilledRequest (the module behind both stream routes)", () => {
  it("refuses a second stream on the same account across routes", async () => {
    const m = await fresh();
    const uid = await m.createUser("br1@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");

    // One route opens a billed request…
    const first = await m.openBilledRequest({
      source: "chat",
      userId: uid,
      chatId: "chat_a",
      debitRef: (id) => `chat:${id}`,
    });
    expect(first).not.toBeInstanceOf(Response);

    // …and the other route is refused by the same lock, not its own.
    const second = await m.openBilledRequest({
      source: "llamaproxy",
      userId: uid,
      chatId: null,
      debitRef: (id) => `llamaproxy:${id}`,
      openThread: async () => "chat_b",
    });
    expect(second).toBeInstanceOf(Response);
    expect((second as Response).status).toBe(429);

    await (first as { cleanup: () => Promise<void> }).cleanup();
  });

  it("creates the audit thread only after the gate admits the request", async () => {
    const m = await fresh();
    const uid = await m.createUser("br2@example.com", "password123");
    // No credits: the gate refuses, so the thread callback must never run.
    let opened = 0;
    const res = await m.openBilledRequest({
      source: "llamaproxy",
      userId: uid,
      chatId: null,
      debitRef: (id) => `llamaproxy:${id}`,
      openThread: async () => {
        opened += 1;
        return "chat_should_not_exist";
      },
    });
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(402);
    expect(opened).toBe(0);
  });
});

describe("openBilledRequest failure paths", () => {
  it("releases the lease when thread creation throws", async () => {
    const m = await fresh();
    const uid = await m.createUser("br3@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");

    await expect(
      m.openBilledRequest({
        source: "llamaproxy",
        userId: uid,
        chatId: null,
        debitRef: (id) => `llamaproxy:${id}`,
        openThread: async () => {
          throw new Error("D1 down");
        },
      }),
    ).rejects.toThrow(/D1 down/);

    // The user's next send must not be refused for the lock TTL with no stream
    // running: the failed open has to have released it.
    expect(await m.renewChatLock({ userId: uid, token: "x" })).toBe(false);
    const gate = await m.billedStreamGate("chat", uid, null);
    expect(gate).not.toBeInstanceOf(Response);
  });
});
