/**
 * Dedicated-GPU data layer: per-user-per-cluster credit balances
 * (gpu_balances) and the user's current rental row (user_pods).
 *
 * Balance semantics mirror lib/credits.ts for the shared pool: whole
 * seconds, never negative, every move audited in credit_txns (reason
 * "gpu_purchase"/"gpu_uptime", ref carries cluster/instance ids).
 */

import { getDb, newId } from "@/lib/db";
import {
  balanceOf as ledgerBalance,
  credit as ledgerCredit,
  debitStatements,
} from "@/lib/ledger";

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

/** Add purchased seconds to a cluster pack through the ledger. */
export async function creditGpu(
  userId: string,
  clusterId: string,
  seconds: number,
  ref: string,
): Promise<void> {
  await ledgerCredit(userId, { kind: "pack", clusterId }, seconds, "gpu_purchase", `gpu:${clusterId}:${ref}`);
}

/** What one uptime tick did, and the state it left behind. */
export interface UptimeBilling {
  /** Seconds actually charged. Zero when nothing was owed or the guard lost. */
  billedSeconds: number;
  /** Where the rental clock now stands. */
  clockMs: number;
  /** Pack balance AFTER the charge, read back from the database. */
  balanceSeconds: number;
}

/** One uptime tick's inputs. An object so the two clocks cannot be swapped. */
export interface UptimeTick {
  userId: string;
  clusterId: string;
  /** The rental clock as last written; the interval runs from here. */
  sinceMs: number;
  /** When this tick observed the rental. */
  nowMs: number;
  /** Ledger reference, e.g. "gpu:<cluster>:instance:<id>". */
  ref: string;
}

/**
 * Claim one wall-clock window by advancing the rental clock.
 *
 * The guard is `billed_upto = sinceMs`: exactly one reconcile moves the clock
 * out of a given window, so two racing ticks cannot both bill it. The balance
 * guard alone could not do this — with a large balance, both ticks would pass
 * it and charge the same interval twice.
 */
async function claimWindow(
  userId: string,
  sinceMs: number,
  clockMs: number,
): Promise<boolean> {
  const res = await (await getDb()).run(
    "UPDATE user_pods SET billed_upto = ?, updated_at = ? WHERE user_id = ? AND billed_upto = ?",
    clockMs,
    Date.now(),
    userId,
    sinceMs,
  );
  return res.changes > 0;
}

/**
 * Bill one interval of rental uptime.
 *
 * Clamped at the remaining balance: a tick that outlasts the balance charges
 * exactly what was left and never overdrafts. The clock only advances by what
 * was actually charged, so a tick that billed nothing retries the same window
 * rather than skipping it.
 *
 * The balance is read back after the guarded write instead of being derived by
 * the caller: the caller cannot know whether a concurrent debit won the guard,
 * and a shadow copy of the balance is what previously let a rental with no paid
 * time survive a tick.
 *
 * Both the elapsed-seconds and the next-clock conversions happen here. The
 * caller used to compute the first and this module the second, which is how the
 * two drifted apart.
 */
export async function billUptime(tick: UptimeTick): Promise<UptimeBilling> {
  const { userId, clusterId, sinceMs, nowMs, ref } = tick;
  const balanceKind = { kind: "pack", clusterId } as const;
  const elapsedSeconds = Math.max(0, Math.floor((nowMs - sinceMs) / 1000));
  let billed = 0;
  if (elapsedSeconds > 0) {
    const room = Math.min(await ledgerBalance(userId, balanceKind), elapsedSeconds);
    // Nothing to charge: leave the clock where it is so the next tick covers
    // the same window. The caller destroys the rental on a zero balance.
    if (room <= 0) {
      return { billedSeconds: 0, clockMs: sinceMs, balanceSeconds: 0 };
    }
    // Claim the window before charging it. Losing the claim means another tick
    // already moved the clock past this window, so there is nothing left here
    // to charge — the balance guard alone could not stop two ticks from both
    // clearing it and billing the same interval twice.
    if (!(await claimWindow(userId, sinceMs, sinceMs + elapsedSeconds * 1000))) {
      return {
        billedSeconds: 0,
        clockMs: sinceMs,
        balanceSeconds: await ledgerBalance(userId, balanceKind),
      };
    }
    const { statements, guardIndex } = debitStatements(userId, balanceKind, room, "gpu_uptime", ref);
    const res = await (await getDb()).batch(statements);
    if ((res[guardIndex]?.changes ?? 0) > 0) billed = room;
  }
  return {
    billedSeconds: billed,
    // The claim already advanced the clock; reporting the old value would make
    // a caller write it back over the claim.
    clockMs: elapsedSeconds > 0 ? sinceMs + elapsedSeconds * 1000 : sinceMs,
    balanceSeconds: await ledgerBalance(userId, balanceKind),
  };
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
