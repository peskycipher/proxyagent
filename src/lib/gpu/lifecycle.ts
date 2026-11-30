/**
 * Dedicated-instance lifecycle (the vast.sh flow, minus the bash).
 *
 * start   → search best offer for the chosen cluster, create the instance,
 *           record it as 'starting'.
 * reconcile → read vast state: while 'running', learn the endpoint, debit
 *           gpu_balances for wall-clock uptime since billed_upto, and
 *           destroy on idle timeout or zero balance (the chosen policy:
 *           destroy immediately, weights re-download on the next start).
 *           Anything vast reports that isn't running/loading self-heals to
 *           'off' so the user can start again cleanly.
 * stop    → destroy now.
 *
 * The UserPodController DO calls these on a 30s alarm so billing and teardown
 * run with zero request traffic; routes call the same functions through the
 * driver in ./control (inline when no DO binding exists, e.g. `next dev`).
 */

import { logger } from "@/lib/logger";
import { track } from "@/lib/telemetry";
import { clusterById } from "./catalog";
import { liveRentalPort, type RentalPort } from "./rental";
import {
  billUptime,
  acquireStartLease,
  releaseStartLease,
  getPodRow,
  gpuBalance,
  putPodRow,
  type GpuPodRow,
} from "./store";

/** Idle window before the instance is destroyed. Reuses the shared-pod knob. */
export const gpuIdleTimeoutMs = () =>
  Number(process.env.POD_IDLE_TIMEOUT_SECONDS || 600) * 1000;

export interface GpuStatus {
  state: "off" | "starting" | "running";
  clusterId: string | null;
  instanceId: number | null;
  endpoint: string | null;
  balanceSeconds: number;
  lastActivityAt: number | null;
  /**
   * Seconds until the idle rule would destroy the instance, or null when no
   * rental is running. Computed here because the window comes from server
   * config; the client shows it, it does not know it.
   */
  idleSecondsLeft: number | null;
}

export class GpuStartError extends Error {}

/**
 * Rent a dedicated instance for the cluster. Requires a paid balance for it.
 * Switching clusters while running destroys the current instance first
 * (one dedicated instance per user).
 */
export async function startGpuPod(
  userId: string,
  clusterId: string,
  modelId?: string,
  port: RentalPort = liveRentalPort(),
): Promise<GpuStatus> {
  if (!clusterById(clusterId)) throw new GpuStartError(`Unknown cluster: ${clusterId}`);
  const row = await getPodRow(userId);
  if (row && row.state !== "off" && row.cluster_id === clusterId) {
    return rentalStatus(userId, row); // already starting/running this cluster
  }
  if (await gpuBalance(userId, clusterId) <= 0) {
    throw new GpuStartError(`no GPU credits for ${clusterId} — buy a pack first`);
  }
  // Serialize instance creation per user (see gpu/store.ts for why the D1
  // lease and not the DO): the winner creates, the loser throws — its pack
  // seconds are already banked and nothing tracked is destroyed.
  const lease = await acquireStartLease(userId);
  if (!lease) {
    throw new GpuStartError("another start is in progress for this user — retry in a moment");
  }
  try {
    // Re-check under the lease: the previous holder may have written its row
    // in the window since our pre-lease read.
    const rowNow = await getPodRow(userId);
    if (rowNow && rowNow.state !== "off") {
      if (rowNow.cluster_id === clusterId) return rentalStatus(userId, rowNow);
      await destroyQuietly(userId, rowNow, "cluster-switch", port);
    }

    const apiKey = crypto.randomUUID().replaceAll('-', "");
    // The served model is the one the user picked (falls back to a cluster
    // match, then the built-in): an admin-added model deploys its own HF
    // repo and serves its own name.
    const cluster = clusterById(clusterId);
    const model = cluster ? await port.modelFor(cluster, modelId) : null;
    let instanceId: number;
    try {
      instanceId = await port.create(clusterId, apiKey, userId, {
        hfRepo: model?.hfRepo ?? null,
        modelName: model?.name ?? null,
        modelFiles: model?.hfRepo ? await port.weightFiles(model.hfRepo) : [],
        // An unconfigured model (the built-in included) keeps the launch
        // fallback; only an admin's captured window overrides it.
        contextTokens: model?.config?.contextTokens ?? null,
      });
    } catch (e) {
      logger.error("gpu start: createInstance failed", { userId, clusterId, error: (e as Error).message });
      throw new GpuStartError(`could not rent an instance right now: ${(e as Error).message}`);
    }
    await putPodRow(userId, {
      cluster_id: clusterId,
      instance_id: instanceId,
      state: "starting",
      endpoint: null,
      api_key: apiKey,
      model_id: model?.id ?? null,
      billed_upto: Date.now(), // rental clock starts here (see reconcile)
      last_activity_at: Date.now(),
    });
    track("gpu.instance_created", { "app.user.id": userId, "app.gpu.cluster": clusterId, "app.pod.id": String(instanceId) });
    return rentalStatus(userId, await getPodRow(userId));
  } finally {
    // The release must not supersede the start's own outcome (return value
    // or the create's error): a D1 blip here just leaves the lease to
    // self-expire, so contain and log it.
    try {
      await releaseStartLease(userId, lease);
    } catch (e) {
      logger.error("gpu start: lease release failed — left to self-expire", {
        userId,
        clusterId,
        error: (e as Error).message,
      });
    }
  }
}

/**
 * One billing/teardown tick. Safe to call from anywhere (DO alarm, status
 * poll): reads vast ground truth, bills uptime, enforces idle and
 * zero-balance destroy. Returns the post-reconcile status.
 */
export async function reconcileGpuPod(
  userId: string,
  port: RentalPort = liveRentalPort(),
): Promise<GpuStatus> {
  const row = await getPodRow(userId);
  if (!row || row.state === "off" || row.instance_id == null) return rentalStatus(userId, row);

  let info;
  try {
    info = await port.inspect(row.instance_id);
  } catch (e) {
    // Control-plane blip: a healthy endpoint is ground truth that the box
    // lives (same fallback philosophy as the shared PodController).
    if (row.state === "running" && row.endpoint && row.api_key && (await port.healthy(row.endpoint, row.api_key))) {
      return rentalStatus(userId, row);
    }
    logger.error("gpu reconcile: getInstance failed", { userId, error: (e as Error).message });
    return rentalStatus(userId, row);
  }

  const now = Date.now();

  if (info.curState === "running" && info.publicIp && info.servePort) {
    const endpoint = `${info.publicIp}:${info.servePort}`;
    let patch: Partial<GpuPodRow> = {};
    if (row.state !== "running" || row.endpoint !== endpoint) {
      patch = { state: "running", endpoint };
      track("gpu.instance_running", { "app.user.id": userId, "app.pod.id": String(row.instance_id) });
    }
    await putPodRow(userId, patch);

    // Uptime is billed from rental, not first health: vast charges the
    // platform from allocation, and the ~40 min weights download is part of
    // what the pack pays for.
    const upto = row.billed_upto ?? now;
    const elapsed = Math.max(0, Math.floor((now - upto) / 1000));
    // One call owns the clamp, the guard, the ms↔s conversion, and the balance
    // after the charge. Nothing here subtracts: the previous version kept its
    // own copy and decided destruction from it, so a lost guard race left a
    // rental alive on a balance nobody had.
    const billing = await billUptime(
      userId,
      row.cluster_id,
      elapsed,
      upto,
      `gpu:${row.cluster_id}:instance:${row.instance_id}`,
    );
    if (billing.billedSeconds > 0) {
      await putPodRow(userId, { billed_upto: billing.clockMs });
    }
    if (billing.balanceSeconds <= 0) {
      await destroyQuietly(userId, { ...row, ...patch }, "balance_exhausted", port);
      return rentalStatus(userId, await getPodRow(userId));
    }
    if (row.last_activity_at && now - row.last_activity_at > gpuIdleTimeoutMs()) {
      await destroyQuietly(userId, { ...row, ...patch }, "idle", port);
      return rentalStatus(userId, await getPodRow(userId));
    }
    return rentalStatus(userId, await getPodRow(userId));
  }

  if (info.curState === "loading" || info.curState === "created" || info.curState === "holding") {
    // Still provisioning (weights download dominates: ~84 GB). billed_upto
    // was set at rental, so elapsed time is billed once it reaches running.
    // Nothing to bill or tear down yet.
    return rentalStatus(userId, row);
  }

  // stopped / exited / error / destroyed: disposable-box policy — tear down
  // fully so the next start rents a fresh offer instead of reviving a
  // half-dead contract.
  logger.info("gpu reconcile: instance not recoverable, destroying", { userId, curState: info.curState });
  await destroyQuietly(userId, row, `state_${info.curState}`, port);
  return rentalStatus(userId, await getPodRow(userId));
}

/** Destroy now (user pressed the button). */
export async function stopGpuPod(
  userId: string,
  port: RentalPort = liveRentalPort(),
): Promise<GpuStatus> {
  const row = await getPodRow(userId);
  if (row && row.state !== "off") await destroyQuietly(userId, row, "user_stop", port);
  return rentalStatus(userId, await getPodRow(userId));
}

// ------------------------------------------------------------ chat routing --

export interface DedicatedTarget {
  /** http://<vast ip>:<host port> — Strata/llama-server on the user's box. */
  base: string;
  apiKey: string;
  /** The --alias the onstart script serves. */
  model: string;
  balanceSeconds: number;
  clusterId: string;
}

/**
 * The user's instance as a chat target: running with learned endpoint and
 * at least one paid second. Null → chat uses the shared pod. The row is
 * trusted as-is (no vast round-trip per message); a dead box that reconcile
 * hasn't caught yet surfaces as a stream error, and the next tick heals it.
 */
export async function dedicatedTarget(
  userId: string,
  port: RentalPort = liveRentalPort(),
): Promise<DedicatedTarget | null> {
  const row = await getPodRow(userId);
  if (!row || row.state !== "running" || !row.endpoint || !row.api_key) return null;
  const balanceSeconds = await gpuBalance(userId, row.cluster_id);
  if (balanceSeconds < 1) return null;
  // The alias must match what the onstart script told Strata to serve —
  // the model recorded at start, or the built-in when the row predates it.
  return {
    base: `http://${row.endpoint}`,
    apiKey: row.api_key,
    model: await port.servedName(row.model_id),
    balanceSeconds,
    clusterId: row.cluster_id,
  };
}

/** Rental underway (starting or running): presence/heartbeat owner shifts to the GPU. */
export async function dedicatedActive(userId: string): Promise<boolean> {
  const row = await getPodRow(userId);
  return !!row && row.state !== "off";
}

/** Balance of the pack tied to the user's current rental (0 when none). */
export async function gpuBalanceForUser(userId: string): Promise<number> {
  const row = await getPodRow(userId);
  return row ? gpuBalance(userId, row.cluster_id) : 0;
}

async function destroyQuietly(
  userId: string,
  row: GpuPodRow,
  reason: string,
  port: RentalPort = liveRentalPort(),
): Promise<void> {
  if (row.instance_id != null) {
    try {
      await port.destroy(row.instance_id);
    } catch (e) {
      // Already gone (404/400 from a previous teardown) is success.
      logger.error(`gpu destroy (${reason}) failed`, { userId, error: (e as Error).message });
    }
  }
  await putPodRow(userId, { state: "off", instance_id: null, endpoint: null, api_key: null, model_id: null, billed_upto: null });
  track("gpu.instance_destroyed", {
    "app.user.id": userId,
    "app.gpu.reason": reason,
    "app.pod.id": String(row.instance_id ?? ""),
  });
}

/**
 * The one rental status constructor. Always reads the balance that pays for
 * the rental: a status whose balance is a placeholder is worse than no status,
 * because a caller cannot tell the difference.
 */
async function rentalStatus(userId: string, row: GpuPodRow | undefined | null): Promise<GpuStatus> {
  const running = !!row && row.state === "running";
  // Same deadline the reconcile tick enforces, so the warning a user sees and
  // the destruction that follows cannot disagree.
  const idleMs = running && row.last_activity_at
    ? row.last_activity_at + gpuIdleTimeoutMs() - Date.now()
    : null;
  return {
    state: row?.state ?? "off",
    clusterId: row?.cluster_id ?? null,
    instanceId: row?.instance_id ?? null,
    endpoint: row?.endpoint ?? null,
    balanceSeconds: row ? await gpuBalance(userId, row.cluster_id) : 0,
    lastActivityAt: row?.last_activity_at ?? null,
    idleSecondsLeft: idleMs === null ? null : Math.max(0, Math.floor(idleMs / 1000)),
  };
}

/** Rental status for a user, read fresh. */
export async function statusWithBalance(userId: string): Promise<GpuStatus> {
  return rentalStatus(userId, await getPodRow(userId));
}
