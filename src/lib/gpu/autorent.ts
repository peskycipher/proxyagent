/**
 * Auto-rent: a confirmed cluster-pack purchase may start the buyer's dedicated
 * instance without them pressing "Start instance" manually.
 *
 * Design (slice OPR.99.0.2.1, seam map in the queue row):
 * - Fired ONLY on the confirmPurchase `credited === true` branch, from both
 *   confirmation paths (gateway webhook + reconcile) — the status='pending'
 *   flip makes that branch fire exactly once per purchase, and any OTHER
 *   trigger condition (e.g. a re-read status) would also match a racing
 *   loser of the flip. Instance creation itself is serialized by the
 *   per-user D1 start lease in startGpuPod: the DO actor serializes its own
 *   input processing but does NOT make vast-API/D1 awaits mutually
 *   exclusive, so two distinct purchases confirming concurrently would
 *   otherwise both observe an off pod and both create (gpu/store.ts).
 * - The seconds credit still happens in confirmPurchase's own D1 batch; this
 *   hook only consumes the balance (startGpuPod's balance>0 gate), so the
 *   "credit once" invariant is untouched.
 * - Best effort by contract: payment is already credited, so a vast failure
 *   (no rentable offers, create error) leaves the seconds banked for the
 *   manual Start button; nothing here must fail the webhook response.
 * - Model selection (owner decision): serve the My GPU model recorded on the
 *   purchase (purchases.model_id), falling back to the cluster default.
 * - Never auto-destroy a running rental for a DIFFERENT cluster: a cross-
 *   cluster top-up is credit-only. The same-cluster-while-running case no-ops
 *   inside startGpuPod, which makes repeated deliveries naturally harmless.
 */

import { logger } from "@/lib/logger";
import { track } from "@/lib/telemetry";
import { gpuRentalsEnabled } from "./provision";
import { getPodRow } from "./store";
import { gpuControl } from "./control";
import type { PurchaseRow } from "@/lib/purchases";

export async function maybeAutoRent(purchase: PurchaseRow): Promise<void> {
  // Cluster packs only; shared-pool purchases are structurally excluded.
  if (!purchase.cluster_id) return;
  // Buying hours must not start billing a box on its own: the buyer opts in
  // when they submit the purchase. A false/unset flag leaves the pack banked
  // for the Start button, which is the same state a failed rent leaves today.
  if (!purchase.autorent) return;
  // gpuRentalsEnabled covers deployments without a vast account key; other
  // statuses (underpaid/expired) never reach the credited branch that calls this.
  if (!gpuRentalsEnabled()) return;

  let row: Awaited<ReturnType<typeof getPodRow>> = undefined;
  try {
    row = await getPodRow(purchase.user_id);
  } catch (e) {
    // Post-confirmation work must never reject through the caller (inline
    // webhook path): a D1 read failure only means the cross-cluster check
    // could not run, so the safe direction is skipping the start (never
    // destroy a rental in unknown state) and leaving the seconds banked.
    logger.error("gpu autorent: pod-state check failed — leaving purchase as-is", {
      userId: purchase.user_id,
      clusterId: purchase.cluster_id,
      purchaseId: purchase.id,
      error: (e as Error).message,
    });
    track("gpu.autorent_failed", {
      "app.user.id": purchase.user_id,
      "app.gpu.cluster": purchase.cluster_id,
      "app.purchase.id": purchase.id,
      "app.gpu.reason": (e as Error).message.slice(0, 120),
    });
    return;
  }
  if (row && row.state !== "off" && row.cluster_id !== purchase.cluster_id) {
    track("gpu.autorent_skipped", {
      "app.user.id": purchase.user_id,
      "app.gpu.cluster": purchase.cluster_id,
      "app.gpu.reason": "renting_different_cluster",
    });
    return; // cross-cluster top-up: bank the seconds, do not destroy the rental
  }

  // The user's My GPU selection at purchase time, or the cluster default.
  const modelId = purchase.model_id ?? undefined;
  try {
    const result = await gpuControl.start(purchase.user_id, purchase.cluster_id, modelId);
    if (!result.ok) throw new Error(result.error);
    track("gpu.autorent_started", {
      "app.user.id": purchase.user_id,
      "app.gpu.cluster": purchase.cluster_id,
      "app.gpu.model": purchase.model_id ?? "cluster_default",
      "app.pod.id": String(result.status.instanceId ?? ""),
      "app.purchase.id": purchase.id,
    });
  } catch (e) {
    logger.error("gpu autorent: rental failed after confirmed purchase — credits remain banked", {
      userId: purchase.user_id,
      clusterId: purchase.cluster_id,
      purchaseId: purchase.id,
      error: (e as Error).message,
    });
    track("gpu.autorent_failed", {
      "app.user.id": purchase.user_id,
      "app.gpu.cluster": purchase.cluster_id,
      "app.purchase.id": purchase.id,
      "app.gpu.reason": (e as Error).message.slice(0, 120),
    });
  }
}

/**
 * Fire-and-forget wrapper for request paths (webhook handlers, reconcile
 * polls): runs the rental outside the response when a waitUntil context
 * exists (OpenNext on Cloudflare), inline otherwise (`next dev`), so the
 * webhook still answers fast and the failure can never reject the confirmation.
 */
export async function fireAutoRent(userId: string, purchaseId: string): Promise<void> {
  const { getPurchase } = await import("@/lib/purchases");
  let purchase;
  try {
    purchase = await getPurchase(purchaseId);
  } catch (e) {
    // Same containment as maybeAutoRent: this runs on a confirmed purchase in
    // the webhook response path — a read failure must not reject the caller.
    logger.error("gpu autorent: purchase re-read failed after confirmation", {
      userId,
      purchaseId,
      error: (e as Error).message,
    });
    track("gpu.autorent_failed", {
      "app.user.id": userId,
      "app.purchase.id": purchaseId,
      "app.gpu.reason": (e as Error).message.slice(0, 120),
    });
    return;
  }
  if (!purchase) return;
  const work = maybeAutoRent(purchase);
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const ctx = getCloudflareContext().ctx;
    if (!ctx) throw new Error("no adapter context");
    ctx.waitUntil(work);
  } catch {
    await work;
  }
}