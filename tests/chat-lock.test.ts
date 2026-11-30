import { describe, it, expect, afterEach, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";

const TMP = path.join(process.cwd(), "data", "test-chat-lock.db");

async function fresh() {
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  process.env.APP_DB_PATH = TMP;
  const db = await import("@/lib/db");
  const users = await import("@/lib/users");
  const lock = await import("@/lib/chat/chat-lock");
  return { db, users, lock };
}

/** The database module `fresh()` returns, named so helpers do not couple to it. */
type DbModule = typeof import("@/lib/db");

/** Age the lock row past its TTL to simulate a crashed holder. */
async function expire(db: DbModule, uid: string) {
  await (await db.getDb()).run(
    "UPDATE chat_locks SET expires_at = ? WHERE user_id = ?",
    Date.now() - 1,
    uid,
  );
}

afterEach(() => {
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  delete process.env.APP_DB_PATH;
  vi.unstubAllGlobals();
});

describe("distributed chat lock (chat_locks TTL row)", () => {
  it("acquires once, refuses a second concurrent acquire, releases", async () => {
    const { users, lock } = await fresh();
    const uid = await users.createUser("l1@example.com", "password123");
    const lease = await lock.acquireChatLock(uid);
    expect(lease).not.toBeNull();
    expect(await lock.acquireChatLock(uid)).toBeNull(); // held
    await lock.releaseChatLock(lease!);
    expect(await lock.acquireChatLock(uid)).not.toBeNull(); // free again
  });

  it("takeover after TTL expiry (crashed holder)", async () => {
    const { db, users, lock } = await fresh();
    const uid = await users.createUser("l2@example.com", "password123");
    expect(await lock.acquireChatLock(uid)).not.toBeNull();
    await expire(db, uid);
    expect(await lock.acquireChatLock(uid)).not.toBeNull();
  });

  it("renew extends the TTL and reports a lost lock after release", async () => {
    const { db, users, lock } = await fresh();
    const uid = await users.createUser("l3@example.com", "password123");
    expect(await lock.renewChatLock({ userId: uid, token: "nothing" })).toBe(false);
    const lease = (await lock.acquireChatLock(uid))!;
    const before = await (await db.getDb()).get<{ expires_at: number }>(
      "SELECT expires_at FROM chat_locks WHERE user_id = ?",
      uid,
    );
    vi.useFakeTimers();
    vi.setSystemTime((before?.expires_at ?? 0) - 10_000);
    expect(await lock.renewChatLock(lease)).toBe(true);
    const after = await (await db.getDb()).get<{ expires_at: number }>(
      "SELECT expires_at FROM chat_locks WHERE user_id = ?",
      uid,
    );
    expect(after!.expires_at).toBeGreaterThan(before!.expires_at);
    vi.useRealTimers();
    await lock.releaseChatLock(lease);
    expect(await lock.renewChatLock(lease)).toBe(false);
  });

  // The defect this interface exists to prevent: a stream that lost the lock
  // to a takeover must not be able to extend or delete the new holder's row.
  it("a superseded holder cannot renew or release the current holder's lock", async () => {
    const { db, users, lock } = await fresh();
    const uid = await users.createUser("l5@example.com", "password123");
    const stale = (await lock.acquireChatLock(uid))!;
    await expire(db, uid);
    const current = (await lock.acquireChatLock(uid))!;
    expect(current.token).not.toBe(stale.token);

    // stale holder's heartbeat: must report lost, must not extend
    expect(await lock.renewChatLock(stale)).toBe(false);

    // stale holder's teardown: must not remove the current holder's row
    await lock.releaseChatLock(stale);
    const row = await (await db.getDb()).get<{ token: string }>(
      "SELECT token FROM chat_locks WHERE user_id = ?",
      uid,
    );
    expect(row?.token).toBe(current.token);
    expect(await lock.renewChatLock(current)).toBe(true);
  });

  it("release is idempotent", async () => {
    const { users, lock } = await fresh();
    const uid = await users.createUser("l4@example.com", "password123");
    const lease = (await lock.acquireChatLock(uid))!;
    await lock.releaseChatLock(lease);
    await lock.releaseChatLock(lease);
    expect(await lock.acquireChatLock(uid)).not.toBeNull();
  });
});
