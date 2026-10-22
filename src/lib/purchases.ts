import { getDb, newId, type DbStmt } from "@/lib/db";
import { logger } from "@/lib/logger";
import { priceUsdCents, secondsForBlock, tierFor } from "@/lib/pricing";
import { clusterById, packUsdCentsFromRate } from "@/lib/gpu/catalog";
import { selectedOfferRateCents } from "@/lib/gpu/provision";

export interface PurchaseRow {
  id: string;
  user_id: string;
  coin: string;
  address_in: string | null;
  seconds: number;
  amount_usd_cents: number;
  status: "pending" | "confirmed" | "expired" | "underpaid";
  created_at: number;
  confirmed_at: number | null;
  gateway_ref: string | null;
  nonce: string | null;
  /** Set for per-GPU credit packs; credits gpu_balances instead of the shared pool. */
  cluster_id: string | null;
  /** The My GPU model selected at purchase time (cluster-pack packs only). */
  model_id: string | null;
}

/**
 * No qualifying priced offer exists for the cluster (or the vast search
 * failed): a per-GPU pack cannot be priced, so the purchase is refused —
 * the slice forbids charging a catalog estimate for one. Shared-pool
 * purchases never throw this.
 */
export class GpuPriceUnavailableError extends Error {}

export async function createPurchase(
  userId: string,
  hours: number,
  coin: string,
  nonce?: string,
  clusterId?: string,
  modelId?: string,
): Promise<PurchaseRow> {
  tierFor(hours); // throws for unknown block sizes
  if (clusterId && !clusterById(clusterId)) throw new Error(`Unknown cluster: ${clusterId}`);
  // The charge uses the same live rate the portal and modal displayed
  // (selectedOfferRateCents is the ONE rate source). Seconds may pass
  // between display and purchase, so the price may move with the market;
  // the confirmation always shows this server-calculated amount. When the
  // market is unpriced the rate is null and the purchase is refused —
  // BEFORE any insert, so nothing is created and nothing is charged off a
  // catalog estimate.
  const clusterRateCents = clusterId ? await selectedOfferRateCents(clusterId) : null;
  if (clusterId && clusterRateCents === null) {
    throw new GpuPriceUnavailableError(`no live GPU price for ${clusterId} right now`);
  }
  const rateCents: number | null = clusterId ? (clusterRateCents as number) : null;
  const row: PurchaseRow = {
    id: newId("pur"),
    user_id: userId,
    coin,
    address_in: null,
    seconds: secondsForBlock(hours),
    amount_usd_cents: rateCents !== null ? packUsdCentsFromRate(rateCents, hours) : priceUsdCents(hours),
    status: "pending",
    created_at: Date.now(),
    confirmed_at: null,
    gateway_ref: null,
    nonce: nonce ?? null,
    cluster_id: clusterId ?? null,
    model_id: clusterId ? modelId ?? null : null,
  };
  await (await getDb()).run(
    "INSERT INTO purchases (id, user_id, coin, address_in, seconds, amount_usd_cents, status, created_at, nonce, cluster_id, model_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    row.id, row.user_id, row.coin, null, row.seconds, row.amount_usd_cents, "pending", row.created_at, row.nonce, row.cluster_id, row.model_id,
  );
  return row;
}

export async function attachCharge(purchaseId: string, addressIn: string): Promise<void> {
  await (await getDb()).run("UPDATE purchases SET address_in = ? WHERE id = ?", addressIn, purchaseId);
}

/** Mark a stale purchase expired (only pending purchases can expire). */
export async function expirePurchase(purchaseId: string): Promise<void> {
  await (await getDb()).run(
    "UPDATE purchases SET status = 'expired' WHERE id = ? AND status = 'pending'",
    purchaseId,
  );
}

export async function getPurchase(purchaseId: string): Promise<PurchaseRow | null> {
  return (await (await getDb()).get<PurchaseRow>("SELECT * FROM purchases WHERE id = ?", purchaseId)) ?? null;
}

export async function listPurchases(userId: string, limit = 20): Promise<PurchaseRow[]> {
  return (await getDb())
    .all<PurchaseRow>("SELECT * FROM purchases WHERE user_id = ? ORDER BY created_at DESC LIMIT ?", userId, limit);
}

/**
 * Idempotently confirm a purchase and credit its seconds.
 * `underpaidUsdCents` (optional) marks purchases that received less than the
 * block price; nothing is credited for them.
 *
 * Concurrency & atomicity: the status flip, balance credit, and ledger row
 * are ONE batch — D1 batches run in an implicit transaction (local driver
 * wraps in one too), so a crash mid-confirm leaves the purchase pending and
 * the webhook retry completes it; the `AND status = 'pending'` guard means
 * concurrent deliveries flip it exactly once, and the loser sees 0 changed
 * rows and re-reads the final state.
 */
export async function confirmPurchase(
  purchaseId: string,
  webhookUuid: string,
  receivedUsdCents?: number,
): Promise<{ credited: boolean; userId: string; seconds: number } | null> {
  const db = await getDb();
  const purchase = await getPurchase(purchaseId);
  if (!purchase) return null;
  if (purchase.status !== "pending") {
    // idempotent: confirmed/underpaid/expired are final
    return { credited: false, userId: purchase.user_id, seconds: purchase.seconds };
  }
  const underpaid =
    typeof receivedUsdCents === "number" &&
    receivedUsdCents < purchase.amount_usd_cents - Math.ceil(purchase.amount_usd_cents * 0.02);
  const status = underpaid ? "underpaid" : "confirmed";
  if (underpaid) {
    // Ops visibility: an underpaid purchase credits nothing; the alert sink
    // (ALERT_WEBHOOK_URL) receives this through the logger so support can
    // reconcile with the customer (docs/error-handling.md).
    logger.error("purchase underpaid — not credited", {
      purchaseId,
      userId: purchase.user_id,
      coin: purchase.coin,
      receivedUsdCents: receivedUsdCents ?? null,
      expectedUsdCents: purchase.amount_usd_cents,
    });
  }

  const stmts: DbStmt[] = [
    {
      sql: "UPDATE purchases SET status = ?, confirmed_at = ?, gateway_ref = ? WHERE id = ? AND status = 'pending'",
      params: [status, Date.now(), webhookUuid, purchaseId],
    },
  ];
  if (status === "confirmed") {
    // Per-GPU packs credit the cluster balance; shared blocks the account pool.
    stmts.push(
      purchase.cluster_id
        ? {
            sql: `INSERT INTO gpu_balances (user_id, cluster_id, balance_seconds) VALUES (?,?,?)
                  ON CONFLICT(user_id, cluster_id) DO UPDATE SET balance_seconds = balance_seconds + excluded.balance_seconds`,
            params: [purchase.user_id, purchase.cluster_id, purchase.seconds],
          }
        : {
            sql: "UPDATE users SET balance_seconds = balance_seconds + ? WHERE id = ?",
            params: [purchase.seconds, purchase.user_id],
          },
      {
        sql: "INSERT INTO credit_txns (id, user_id, delta_seconds, reason, ref, created_at) VALUES (?,?,?,?,?,?)",
        params: [
          newId("txn"),
          purchase.user_id,
          purchase.seconds,
          purchase.cluster_id ? "gpu_purchase" : `purchase:${purchase.id}`,
          purchase.cluster_id ? `gpu:${purchase.cluster_id}:${purchase.id}` : webhookUuid,
          Date.now(),
        ],
      },
    );
  }
  const results = await db.batch(stmts);
  if ((results[0]?.changes ?? 0) === 0) {
    // Another delivery confirmed it first.
    const latest = await getPurchase(purchaseId);
    return latest ? { credited: false, userId: latest.user_id, seconds: latest.seconds } : null;
  }

  return { credited: status === "confirmed", userId: purchase.user_id, seconds: purchase.seconds };
}
