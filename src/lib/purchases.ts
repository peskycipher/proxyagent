import { getDb, newId, type DbStmt } from "@/lib/db";
import { creditStatements } from "@/lib/ledger";
import { logger } from "@/lib/logger";
import { priceUsdCents, secondsForBlock, tierFor } from "@/lib/pricing";
import { clusterById } from "@/lib/gpu/catalog";
import { quoteCluster } from "@/lib/gpu/provision";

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
  /** Did the buyer ask for the rental to start on confirmation? */
  autorent: number;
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
  autorent?: boolean,
): Promise<PurchaseRow> {
  tierFor(hours); // throws for unknown block sizes
  if (clusterId && !clusterById(clusterId)) throw new Error(`Unknown cluster: ${clusterId}`);
  // The charge uses the same quote the portal and modal displayed. Seconds may
  // pass between display and purchase, so the price may move with the market;
  // the confirmation always shows this server-calculated amount. When the
  // market is unpriced the quote carries no rate and the purchase is refused —
  // BEFORE any insert, so nothing is created and nothing is charged off a
  // catalogue estimate.
  const quote = clusterId ? await quoteCluster(clusterId) : null;
  if (quote && quote.rateCents === null) {
    throw new GpuPriceUnavailableError(`no live GPU price for ${clusterId} right now`);
  }
  // The pack price comes from the quote's own pack list, so the amount charged
  // is literally the amount shown.
  const rateCents = quote?.rateCents ?? null;
  const row: PurchaseRow = {
    id: newId("pur"),
    user_id: userId,
    coin,
    address_in: null,
    seconds: secondsForBlock(hours),
    amount_usd_cents:
      quote?.packs?.find((p) => p.hours === hours)?.cents ?? priceUsdCents(hours),
    status: "pending",
    created_at: Date.now(),
    confirmed_at: null,
    gateway_ref: null,
    nonce: nonce ?? null,
    cluster_id: clusterId ?? null,
    model_id: clusterId ? modelId ?? null : null,
    autorent: clusterId && autorent ? 1 : 0,
  };
  await (await getDb()).run(
    "INSERT INTO purchases (id, user_id, coin, address_in, seconds, amount_usd_cents, status, created_at, nonce, cluster_id, model_id, autorent) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    row.id, row.user_id, row.coin, null, row.seconds, row.amount_usd_cents, "pending", row.created_at, row.nonce, row.cluster_id, row.model_id, row.autorent,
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
    // The ledger owns the balance move and its audit row; purchase
    // confirmation only composes them into its own status-flip batch.
    const balance = purchase.cluster_id
      ? ({ kind: "pack", clusterId: purchase.cluster_id } as const)
      : ({ kind: "account" } as const);
    stmts.push(
      ...creditStatements(
        purchase.user_id,
        balance,
        purchase.seconds,
        purchase.cluster_id ? "gpu_purchase" : `purchase:${purchase.id}`,
        purchase.cluster_id ? `gpu:${purchase.cluster_id}:${purchase.id}` : webhookUuid,
      ),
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
