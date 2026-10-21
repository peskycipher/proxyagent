/**
 * Dedicated-GPU data layer: per-user-per-cluster credit balances
 * (gpu_balances) and the user's current rental row (user_pods).
 *
 * Balance semantics mirror lib/credits.ts for the shared pool: whole
 * seconds, never negative, every move audited in credit_txns (reason
 * "gpu_purchase"/"gpu_uptime", ref carries cluster/instance ids).
 */

import { getDb, newId } from "@/lib/db";

export type PodState = "off" | "starting" | "running";

export interface GpuPodRow {
  user_id: string;
  cluster_id: string;
  instance_id: number | null;
  state: PodState;
  endpoint: string | null;
  api_key: string | null;
  model_id: string | null;
  billed_upto: number | null;
  last_activity_at: number | null;
  created_at: number;
  updated_at: number;
}

export async function gpuBalance(userId: string, clusterId: string): Promise<number> {
  const row = await (await getDb()).get<{ balance_seconds: number }>(
    "SELECT balance_seconds FROM gpu_balances WHERE user_id = ? AND cluster_id = ?",
    userId,
    clusterId,
  );
  return row?.balance_seconds ?? 0;
}

export async function gpuBalances(userId: string): Promise<Record<string, number>> {
  const rows = await (await getDb()).all<{ cluster_id: string; balance_seconds: number }>(
    "SELECT cluster_id, balance_seconds FROM gpu_balances WHERE user_id = ?",
    userId,
  );
  return Object.fromEntries(rows.map((r) => [r.cluster_id, r.balance_seconds]));
}

/** Atomically add purchased seconds to a cluster balance (idempotent-safe upsert). */
export async function creditGpu(
  userId: string,
  clusterId: string,
  seconds: number,
  ref: string,
): Promise<void> {
  if (!Number.isInteger(seconds) || seconds <= 0) throw new Error("credit delta must be a positive integer");
  const now = Date.now();
  await (await getDb()).batch([
    {
      sql: `INSERT INTO gpu_balances (user_id, cluster_id, balance_seconds) VALUES (?,?,?)
            ON CONFLICT(user_id, cluster_id) DO UPDATE SET balance_seconds = balance_seconds + excluded.balance_seconds`,
      params: [userId, clusterId, seconds],
    },
    {
      sql: "INSERT INTO credit_txns (id, user_id, delta_seconds, reason, ref, created_at) VALUES (?,?,?,?,?,?)",
      params: [newId("txn"), userId, seconds, "gpu_purchase", `gpu:${clusterId}:${ref}`, now],
    },
  ]);
}

/**
 * Debit consumed uptime, clamped at the remaining balance (a tick that
 * outlasts the balance bills exactly what was left, never overdrafts).
 * Returns the seconds actually billed — 0 when a concurrent debit took the
 * balance first (the guard makes the write a no-op; the winner billed this
 * window and advanced the clock).
 */
export async function debitGpu(
  userId: string,
  clusterId: string,
  seconds: number,
  ref: string,
): Promise<number> {
  if (!Number.isInteger(seconds) || seconds <= 0) return 0;
  const db = await getDb();
  const bal = await gpuBalance(userId, clusterId);
  const billed = Math.min(bal, seconds);
  if (billed <= 0) return 0;
  const res = await db.batch([
    {
      sql: "INSERT INTO credit_txns (id, user_id, delta_seconds, reason, ref, created_at) SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM gpu_balances WHERE user_id = ? AND cluster_id = ? AND balance_seconds >= ?)",
      params: [newId("txn"), userId, -billed, "gpu_uptime", ref, Date.now(), userId, clusterId, billed],
    },
    {
      sql: "UPDATE gpu_balances SET balance_seconds = balance_seconds - ? WHERE user_id = ? AND cluster_id = ? AND balance_seconds >= ?",
      params: [billed, userId, clusterId, billed],
    },
  ]);
  return (res[0]?.changes ?? 0) > 0 ? billed : 0;
}

// ---------------------------------------------------------------- user_pods --

export async function getPodRow(userId: string): Promise<GpuPodRow | undefined> {
  return (
    (await (await getDb()).get<GpuPodRow>("SELECT * FROM user_pods WHERE user_id = ?", userId)) ?? undefined
  );
}

/** Create-or-replace the user's rental row (one dedicated instance at a time). */
export async function putPodRow(
  userId: string,
  patch: Partial<Omit<GpuPodRow, "user_id" | "created_at" | "updated_at">>,
): Promise<void> {
  const now = Date.now();
  const existing = await getPodRow(userId);
  if (!existing) {
    await (await getDb()).run(
      `INSERT INTO user_pods (user_id, cluster_id, instance_id, state, endpoint, api_key, model_id, billed_upto, last_activity_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      userId,
      patch.cluster_id ?? "",
      patch.instance_id ?? null,
      patch.state ?? "off",
      patch.endpoint ?? null,
      patch.api_key ?? null,
      patch.model_id ?? null,
      patch.billed_upto ?? null,
      patch.last_activity_at ?? null,
      now,
      now,
    );
    return;
  }
  const keys = Object.keys(patch) as (keyof typeof patch)[];
  if (keys.length === 0) return;
  await (await getDb()).run(
    `UPDATE user_pods SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE user_id = ?`,
    ...keys.map((k) => patch[k]),
    now,
    userId,
  );
}

/** Chat heartbeat: push the idle deadline forward. Fire-and-forget callers. */
export async function touchPodActivity(userId: string): Promise<void> {
  await (await getDb()).run(
    "UPDATE user_pods SET last_activity_at = ? WHERE user_id = ? AND state != 'off'",
    Date.now(),
    userId,
  );
}

// ------------------------------------------------------- gpu start leases --

/**
 * Per-user reservation around instance creation. This is the serialization
 * point that the Durable Object is not: DO input events overlap at awaits,
 * so two racing starts can both observe an off row. The winner of the lease
 * creates; the loser throws and leaves its credits banked. Self-expiring so
 * a crashed holder cannot wedge future starts; the holder releases on every
 * path that returns.
 *
 * The 180s TTL is ~2x the abort-bounded longest legitimate hold (every
 * provider call in the create chain carries its own fetch cap — offer
 * search ≤30s (cached), create PUT ≤30s, HF weights ≤20s, plus a ≤30s
 * destroy when a cluster switch crosses expiry — ≤110s stacked worst
 * case), so an in-flight create never outlives the lease. The cost of the
 * margin is bounded: a crashed holder wedges starts at most this long
 * before self-expiry.
 */
export const GPU_START_LEASE_TTL_MS = 180_000;

/** Returns the lease token when acquired, null when a live lease is held. */
export async function acquireStartLease(userId: string): Promise<string | null> {
  const token = newId("lease");
  const res = await (await getDb()).run(
    `INSERT INTO gpu_start_leases (user_id, lease_id, expires_at) VALUES (?,?,?)
     ON CONFLICT(user_id) DO UPDATE SET lease_id = excluded.lease_id, expires_at = excluded.expires_at
     WHERE gpu_start_leases.expires_at <= ?`,
    userId,
    token,
    Date.now() + GPU_START_LEASE_TTL_MS,
    Date.now(),
  );
  return (res.changes ?? 0) > 0 ? token : null;
}

/** Token-guarded release: a stale holder cannot steal a re-leased slot. */
export async function releaseStartLease(userId: string, token: string): Promise<void> {
  await (await getDb()).run(
    "DELETE FROM gpu_start_leases WHERE user_id = ? AND lease_id = ?",
    userId,
    token,
  );
}
