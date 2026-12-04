import { getDb, type DbStmt } from "@/lib/db";
import { creditStatements } from "@/lib/ledger";
import { BTCPAY_COINS } from "@/lib/btcpay";
import { getPurchase, type PurchaseRow } from "@/lib/purchases";
import { sendPaymentEmail } from "@/lib/mailer";
import { logger } from "@/lib/logger";
import { track } from "@/lib/telemetry";

/**
 * Settlement — the one step that turns a confirmed payment into a credited
 * balance, an ops notification, and a telemetry event (ADR-0002).
 *
 * Both payment rails and reconciliation call `settle`; none of them writes a
 * purchase status, a ledger row, a receipt, or a telemetry event itself. That
 * is what makes "both rails settle the same way" true instead of aspirational.
 *
 * Idempotency and atomicity
 * -------------------------
 * The status flip, the balance credit, and the ledger row are ONE batch. D1
 * batches run in an implicit transaction (the local driver wraps in one too),
 * so a crash mid-settle leaves the purchase pending and the retry completes it.
 * The `AND status = 'pending'` guard means concurrent deliveries flip it
 * exactly once; the loser sees zero changed rows and reports the final state
 * without repeating any effect.
 *
 * Effects are at-most-once and best-effort. They run after the batch commits,
 * because an email about an uncredited purchase would be a lie. A process
 * death between commit and effect loses that one email; the redelivery is
 * already-final, so it does not resend. An outbox would make this exactly-once
 * and is deliberately out of scope.
 */

/** Whole-percent tolerance for a payment that arrives slightly short. */
const UNDERPAYMENT_TOLERANCE = 0.02;

/** What a settlement attempt did, as the caller can observe it. */
export type SettlementOutcome =
  | { status: "confirmed"; purchase: PurchaseRow }
  | { status: "underpaid"; purchase: PurchaseRow }
  | { status: "already-final"; purchase: PurchaseRow }
  | { status: "not-found" };

export interface SettlementInput {
  purchaseId: string;
  /**
   * The rail's own proof that the money arrived: a CryptAPI uuid, a BTCPay
   * invoice id, or a reconciliation reference. Recorded once, in
   * `settlement_ref`; the rail's charge id in `gateway_ref` is never touched.
   */
  reference: string;
  /** What the rail says arrived, in USD cents. Absent = trust the rail's gate. */
  receivedUsdCents?: number;
}

/**
 * Settle one purchase idempotently.
 *
 * `pending` becomes `confirmed` (credited) or `underpaid` (credited nothing);
 * any other status is final and returns `already-final`. A missing purchase
 * returns `not-found` — callers decide whether that is a 400 or a skip.
 */
export async function settle(input: SettlementInput): Promise<SettlementOutcome> {
  const purchase = await getPurchase(input.purchaseId);
  if (!purchase) return { status: "not-found" };
  if (purchase.status !== "pending") return { status: "already-final", purchase };

  // A payment within the tolerance of the price is settled in full; below it,
  // nothing is credited (the 2% absorbs conversion and fee rounding).
  const underpaid =
    typeof input.receivedUsdCents === "number" &&
    input.receivedUsdCents <
      purchase.amount_usd_cents - Math.ceil(purchase.amount_usd_cents * UNDERPAYMENT_TOLERANCE);
  const status = underpaid ? "underpaid" : "confirmed";

  if (underpaid) {
    // Ops visibility: an underpaid purchase credits nothing; the alert sink
    // (ALERT_WEBHOOK_URL) receives this through the logger so support can
    // reconcile with the customer (docs/error-handling.md).
    logger.error("purchase underpaid — not credited", {
      purchaseId: purchase.id,
      userId: purchase.user_id,
      coin: purchase.coin,
      receivedUsdCents: input.receivedUsdCents ?? null,
      expectedUsdCents: purchase.amount_usd_cents,
    });
  }

  const stmts: DbStmt[] = [
    {
      sql: "UPDATE purchases SET status = ?, confirmed_at = ?, settlement_ref = ? WHERE id = ? AND status = 'pending'",
      params: [status, Date.now(), input.reference, purchase.id],
    },
  ];
  if (status === "confirmed") {
    // The ledger owns the balance move and its audit row; settlement only
    // composes them into its own status-flip batch.
    stmts.push(
      ...creditStatements(purchase.user_id, purchase.seconds, `purchase:${purchase.id}`, input.reference),
    );
  }

  const results = await (await getDb()).batch(stmts);
  if ((results[0]?.changes ?? 0) === 0) {
    // Another delivery settled it first; report the final state, no effects.
    const latest = await getPurchase(purchase.id);
    return latest ? { status: "already-final", purchase: latest } : { status: "not-found" };
  }

  if (status === "confirmed") await announce(purchase);

  return { status, purchase };
}

/**
 * The receipt: one telemetry event and one ops email for a credited purchase.
 * Never throws — settlement must not fail because a notification did.
 */
async function announce(purchase: PurchaseRow): Promise<void> {
  track("purchase.credited", {
    "app.user.id": purchase.user_id,
    "app.purchase.id": purchase.id,
    "app.purchase.coin": purchase.coin,
    "app.purchase.rail": BTCPAY_COINS.includes(purchase.coin) ? "btcpay" : "cryptapi",
    "app.purchase.seconds": purchase.seconds,
    "app.purchase.usd_cents": purchase.amount_usd_cents,
  });
  await sendPaymentEmail({
    purchaseId: purchase.id,
    coin: purchase.coin,
    seconds: purchase.seconds,
    amountUsdCents: purchase.amount_usd_cents,
  });
}
