import { DurableObject } from "cloudflare:workers";
import { logger } from "@/lib/logger";
import { getPodRow, touchPodActivity } from "./store";
import {
  reconcileGpuPod,
  startGpuPod,
  statusWithBalance,
  stopGpuPod,
  type GpuStatus,
} from "./lifecycle";

/**
 * Per-user dedicated-instance controller.
 *
 * One actor per user (idFromName(userId)) owning the 30s clock that bills
 * gpu_balances for wall-clock uptime and enforces the destroy policy (idle
 * timeout / zero balance). The alarm fires with zero traffic — an open
 * browser tab is not required to keep the rental honest, and an abandoned
 * rental cannot run unpaid: balance exhaustion destroys the instance.
 *
 * Routes call the same lifecycle functions through ./control; the DO's value
 * is serialization (one reconcile at a time per user) and the clock.
 */

const GPU_TICK_MS = 30_000;

export class UserPodController extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    void this.restoreAlarm();
  }

  /** A deploy/isolate restart must not stop the billing clock. */
  private async restoreAlarm(): Promise<void> {
    try {
      const userId = await this.ctx.storage.get<string>("userId");
      if (!userId) return;
      const armed = await this.ctx.storage.getAlarm();
      if (armed === null) {
        const row = await getPodRow(userId);
        if (row && row.state !== "off") await this.ctx.storage.setAlarm(Date.now() + GPU_TICK_MS);
      }
    } catch (e) {
      logger.error("user pod controller alarm restore failed", { error: (e as Error).message });
    }
  }

  private async remember(userId: string): Promise<void> {
    if ((await this.ctx.storage.get<string>("userId")) !== userId) {
      await this.ctx.storage.put("userId", userId);
    }
  }

  /** Arm the next tick unless the pod is off (alarm auto-lapses when unset). */
  private async armNextTick(): Promise<void> {
    const userId = await this.ctx.storage.get<string>("userId");
    if (!userId) return;
    const row = await getPodRow(userId);
    if (!row || row.state === "off") return;
    await this.ctx.storage.setAlarm(Date.now() + GPU_TICK_MS);
  }

  /** Tagged result: thrown errors lose their message across the DO boundary. */
  async start(
    userId: string,
    clusterId: string,
    modelId?: string,
  ): Promise<{ ok: true; status: GpuStatus } | { ok: false; error: string }> {
    await this.remember(userId);
    try {
      const status = await startGpuPod(userId, clusterId, modelId);
      await this.armNextTick();
      return { ok: true, status };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  async status(userId: string): Promise<GpuStatus> {
    await this.remember(userId);
    await reconcileGpuPod(userId);
    await this.armNextTick();
    return statusWithBalance(userId);
  }

  async stop(userId: string): Promise<GpuStatus> {
    await this.remember(userId);
    const status = await stopGpuPod(userId);
    // Teardown done: no re-arm; any queued alarm re-checks state and no-ops.
    await this.ctx.storage.deleteAlarm();
    return status;
  }

  /** Chat heartbeat — push the idle deadline forward. Never blocks the chat. */
  async touch(userId: string): Promise<void> {
    await this.remember(userId);
    await touchPodActivity(userId);
  }

  async alarm(): Promise<void> {
    const userId = await this.ctx.storage.get<string>("userId");
    if (!userId) return;
    try {
      await reconcileGpuPod(userId);
    } catch (e) {
      logger.error("user pod tick failed", { userId, error: (e as Error).message });
    }
    await this.armNextTick();
  }
}
