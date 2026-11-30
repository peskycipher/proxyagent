import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { getDb, newId, operatorSeedStatements } from "@/lib/db";

/** scrypt hash: scrypt$N$salt$hash (all hex) — no external deps. */
function hashPassword(password: string): string {
  const N = 16384, r = 8, p = 1;
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64, { N, r, p });
  return `scrypt$${N}$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, nStr, saltHex, hashHex] = stored.split("$");
  if (scheme !== "scrypt") return false;
  const hash = scryptSync(password, Buffer.from(saltHex, "hex"), hashHex.length / 2, { N: Number(nStr), r: 8, p: 1 });
  return timingSafeEqual(hash, Buffer.from(hashHex, "hex"));
}

/**
 * Every new account starts standard. Which account is the operator is not a
 * signup-time decision: the schema seeds that flag once, and afterwards the
 * column is the only authority, so a deliberate demotion survives a deploy.
 */
const NEW_ACCOUNT_TYPE = "standard";

export async function createUser(email: string, password: string): Promise<string> {
  const normalized = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) throw new Error("invalid email");
  if (password.length < 8) throw new Error("password must be at least 8 characters");
  const id = newId("usr");
  try {
    await (await getDb())
      .run(
        "INSERT INTO users (id, email, password_hash, balance_seconds, account_type, created_at) VALUES (?,?,?,0,?,?)",
        id, normalized, hashPassword(password), NEW_ACCOUNT_TYPE, Date.now(),
      );
  } catch (e) {
    if (String((e as Error).message).includes("UNIQUE")) throw new Error("email already registered");
    throw e;
  }
  // A fresh database claims the seed marker before anyone signs up, so the
  // operator's promotion is applied here instead of waiting for a later boot.
  // No-ops once claimed.
  const db = await getDb();
  for (const sql of operatorSeedStatements()) await db.run(sql).catch(() => undefined);
  return id;
}

/**
 * OAuth sign-in: find the local user by email, or create one with an
 * unusable password hash (OAuth users never sign in with a password).
 * Returns null for an invalid email.
 */
export async function upsertUserByEmail(email: string): Promise<string | null> {
  const normalized = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) return null;
  const db = await getDb();
  const existing = await db.get<{ id: string }>("SELECT id FROM users WHERE email = ?", normalized);
  if (existing) return existing.id;
  const id = newId("usr");
  try {
    const throwaway = hashPassword(randomBytes(32).toString("hex"));
    await db.run(
      "INSERT INTO users (id, email, password_hash, balance_seconds, account_type, created_at) VALUES (?,?,?,0,?,?)",
      id, normalized, throwaway, NEW_ACCOUNT_TYPE, Date.now(),
    );
  } catch (e) {
    if (!String((e as Error).message).includes("UNIQUE")) throw e;
    // Concurrent insert won the race — fall back to a read.
    const row = await db.get<{ id: string }>("SELECT id FROM users WHERE email = ?", normalized);
    return row?.id ?? null;
  }
  // Same reason as createUser: an OAuth account may be the operator's first.
  for (const sql of operatorSeedStatements()) await db.run(sql).catch(() => undefined);
  return id;
}

export async function getUserByEmail(email: string): Promise<{ id: string; email: string; password_hash: string; balance_seconds: number } | null> {
  const row = await (await getDb())
    .get<{ id: string; email: string; password_hash: string; balance_seconds: number }>(
      "SELECT id, email, password_hash, balance_seconds FROM users WHERE email = ?",
      email.trim().toLowerCase(),
    );
  return row ?? null;
}

export async function getUserById(id: string): Promise<{ id: string; email: string; balance_seconds: number; avatar: string | null; username: string | null; account_type: string } | null> {
  const row = await (await getDb())
    .get<{ id: string; email: string; balance_seconds: number; avatar: string | null; username: string | null; account_type: string }>("SELECT id, email, balance_seconds, avatar, username, account_type FROM users WHERE id = ?", id);
  return row ?? null;
}

/**
 * Sets (or clears, with an empty username) the public username. Returns
 * { ok: false, reason: "taken" } when another user already holds it.
 */
export async function setUsername(id: string, username: string): Promise<{ ok: true } | { ok: false; reason: "taken" }> {
  const db = await getDb();
  const normalized = username.trim();
  try {
    if (normalized) {
      await db.run("UPDATE users SET username = ? WHERE id = ?", normalized, id);
    } else {
      await db.run("UPDATE users SET username = NULL WHERE id = ?", id);
    }
  } catch (e) {
    if (String((e as Error).message).includes("UNIQUE")) return { ok: false, reason: "taken" };
    throw e;
  }
  return { ok: true };
}

/** Stores a profile picture (a small data URL, already resized client-side). */
export async function setUserAvatar(id: string, dataUrl: string): Promise<void> {
  await (await getDb()).run("UPDATE users SET avatar = ? WHERE id = ?", dataUrl, id);
}

export async function clearUserAvatar(id: string): Promise<void> {
  await (await getDb()).run("UPDATE users SET avatar = NULL WHERE id = ?", id);
}
