import { getDb } from "@/lib/db";

/**
 * Distributed per-user chat lock — one in-flight stream per account, across
 * instances (replaces the old per-isolate in-memory Set).
 *
 * The lock is a TTL row in the `chat_locks` table:
 * - Acquire is a single upsert that only succeeds when the row is absent or
 *   expired — SQLite serializes writes, so concurrent acquires resolve to one
 *   winner, and a crashed holder's lock is automatically taken over after the
 *   TTL (no cleanup process needed).
 * - A live stream renews the TTL on a heartbeat well inside the TTL, so a
 *   minutes-long stream never expires while it is actually running.
 * - Acquisition returns an owner token. Renewals and releases must present it,
 *   so a holder that lost the lock to a takeover can no longer extend or
 *   delete the new holder's row. Without the token the lock's identity was the
 *   user id alone, which let a stale stream keep a live one's row alive and
 *   then delete it on teardown.
 */

const CHAT_LOCK_TTL_MS = 90_000;
export const CHAT_LOCK_RENEW_INTERVAL_MS = 30_000;

/** Proof that a caller owns the lock. Only its holder can renew or release. */
export interface ChatLockLease {
  userId: string;
  token: string;
}

let tokenCounter = 0;

/** A token unique per acquisition within this isolate and across restarts. */
function newLockToken(): string {
  tokenCounter += 1;
  return `${Date.now().toString(36)}-${tokenCounter.toString(36)}-${crypto.randomUUID()}`;
}

/**
 * Try to take the chat lock. Returns the lease when free or expired, or null
 * when another stream holds it.
 */
export async function acquireChatLock(userId: string): Promise<ChatLockLease | null> {
  const db = await getDb();
  const now = Date.now();
  const token = newLockToken();
  const res = await db.run(
    `INSERT INTO chat_locks (user_id, token, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
     WHERE chat_locks.expires_at <= ?`,
    userId, token, now + CHAT_LOCK_TTL_MS, now,
  );
  return res.changes > 0 ? { userId, token } : null;
}

/**
 * Extend the lock (heartbeat). False means we no longer hold it — the row was
 * taken over after expiry, or released.
 */
export async function renewChatLock(lease: ChatLockLease): Promise<boolean> {
  const db = await getDb();
  const res = await db.run(
    "UPDATE chat_locks SET expires_at = ? WHERE user_id = ? AND token = ?",
    Date.now() + CHAT_LOCK_TTL_MS, lease.userId, lease.token,
  );
  return res.changes > 0;
}

/**
 * Release the lock. Idempotent, and a no-op for a superseded holder: only the
 * token that owns the row can delete it.
 */
export async function releaseChatLock(lease: ChatLockLease): Promise<void> {
  const db = await getDb();
  await db.run("DELETE FROM chat_locks WHERE user_id = ? AND token = ?", lease.userId, lease.token);
}
