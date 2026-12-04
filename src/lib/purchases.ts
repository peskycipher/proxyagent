import { getDb, newId } from "@/lib/db";
import { priceUsdCents, secondsForBlock, tierFor } from "@/lib/pricing";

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
  /** The rail's charge id, e.g. a BTCPay invoice id. Reconciliation polls it. */
  gateway_ref: string | null;
  /** The rail's proof of settlement. Written once, by the settlement module. */
  settlement_ref: string | null;
  nonce: string | null;
}

/**
 * Create a pending purchase for a time block. The price comes from
 * `priceUsdCents` — the same function the portal and chat card render, so the
 * amount charged is the amount shown.
 */
export async function createPurchase(
  userId: string,
  hours: number,
  coin: string,
  nonce?: string,
): Promise<PurchaseRow> {
  tierFor(hours); // throws for unknown block sizes
  const row: PurchaseRow = {
    id: newId("pur"),
    user_id: userId,
    coin,
    address_in: null,
    seconds: secondsForBlock(hours),
    amount_usd_cents: priceUsdCents(hours),
    status: "pending",
    created_at: Date.now(),
    confirmed_at: null,
    gateway_ref: null,
    settlement_ref: null,
    nonce: nonce ?? null,
  };
  await (await getDb()).run(
    "INSERT INTO purchases (id, user_id, coin, address_in, seconds, amount_usd_cents, status, created_at, nonce) VALUES (?,?,?,?,?,?,?,?,?)",
    row.id, row.user_id, row.coin, null, row.seconds, row.amount_usd_cents, "pending", row.created_at, row.nonce,
  );
  return row;
}

/**
 * Record where the payment goes. `gatewayRef` is the rail's own id for the
 * charge (a BTCPay invoice id). It is never overwritten: settlement records
 * its own proof separately, so reconciliation can poll the charge id after
 * the purchase is final.
 */
export async function attachCharge(
  purchaseId: string,
  addressIn: string,
  gatewayRef?: string,
): Promise<void> {
  await (await getDb()).run(
    "UPDATE purchases SET address_in = ?, gateway_ref = COALESCE(?, gateway_ref) WHERE id = ?",
    addressIn,
    gatewayRef ?? null,
    purchaseId,
  );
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
