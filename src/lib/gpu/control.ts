import { getCloudflareContext } from "@opennextjs/cloudflare";
import { logger } from "@/lib/logger";
import type { UserPodController } from "./UserPodController";
import {
  reconcileGpuPod,
  startGpuPod,
  statusWithBalance,
  stopGpuPod,
  type GpuStatus,
} from "./lifecycle";
import { touchPodActivity } from "./store";

/**
 * Dedicated-instance driver selection (same shape as pod/control.ts):
 * - "durable": USER_POD_CONTROLLER actor per user — serialized reconciles
 *   plus the alarm-driven billing clock.
 * - "inline": `next dev` / degraded fallback — lifecycle runs in-request;
 *   billing still happens, but only while someone polls /api/gpu/status
 *   (no alarms without a DO). Chat heartbeats keep the clock honest anyway.
 */

interface GpuControl {
  start(userId: string, clusterId: string, modelId?: string): Promise<StartResult>;
  status(userId: string): Promise<GpuStatus>;
  stop(userId: string): Promise<GpuStatus>;
  touch(userId: string): void;
}

/** Stubs are request-bound I/O objects in workerd — resolve fresh per call
 * (the shared pod learned this the hard way, see pod/control.ts). */
function stub(userId: string): UserPodController | null {
  try {
    const ns = getCloudflareContext().env.USER_POD_CONTROLLER as
      | DurableObjectNamespace<UserPodController>
      | undefined;
    return ns ? ns.get(ns.idFromName(userId)) : null;
  } catch {
    return null;
  }
}

type StartResult = { ok: true; status: GpuStatus } | { ok: false; error: string };

export const gpuControl: GpuControl = {
  async start(userId, clusterId, modelId?): Promise<StartResult> {
    const s = stub(userId);
    if (!s) {
      try {
        return { ok: true, status: await startGpuPod(userId, clusterId, modelId) };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    }
    try {
      return await s.start(userId, clusterId, modelId);
    } catch (e) {
      logger.error("gpu control start failed", { userId, error: (e as Error).message });
      return { ok: false, error: (e as Error).message };
    }
  },
  async status(userId) {
    const s = stub(userId);
    if (!s) {
      await reconcileGpuPod(userId);
      return statusWithBalance(userId);
    }
    try {
      return await s.status(userId);
    } catch (e) {
      logger.error("gpu control status failed; inline fallback", { userId, error: (e as Error).message });
      return statusWithBalance(userId);
    }
  },
  async stop(userId) {
    const s = stub(userId);
    return s ? s.stop(userId) : stopGpuPod(userId);
  },
  touch(userId) {
    const s = stub(userId);
    const p = s ? s.touch(userId) : touchPodActivity(userId);
    void p.catch((e: unknown) => logger.debug("gpu touch failed", { userId, error: e instanceof Error ? e.message : String(e) }));
  },
};
