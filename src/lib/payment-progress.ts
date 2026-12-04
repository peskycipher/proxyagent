/**
 * The Monero payment lifecycle, as one pure model.
 *
 * The panel used to show a single word, "pending", from the moment the address
 * appeared until the balance changed. A customer who has sent their XMR reads
 * that as "nothing happened", and cannot tell a deposit BTCPay has seen from one
 * the network has not reached yet. This module turns the rail's own readings into
 * an ordered set of stages, so the screen renders a position in a sequence
 * instead of a boolean.
 *
 * The shape is a discriminated union rather than a set of flags: a payment is in
 * exactly one stage, and each stage carries only the data that stage can show.
 * That is what keeps "3 of 10 confirmations" from being renderable while waiting
 * for a deposit, and it deletes the branch ladder a group of booleans would need.
 *
 * Modelled on ChangeNow's exchange status: a short vertical list of milestones,
 * each with a state (done, current, pending), the current one carrying the live
 * detail and an expectation of what happens next.
 */

/** How much of the payment BTChat has to settle it. */
export type PaymentStage =
  | "awaiting-payment"
  | "confirming"
  | "credited"
  | "underpaid"
  | "expired";

export interface PaymentProgress {
  stage: PaymentStage;
  /** The milestone list in order, each labelled for the screen. */
  milestones: Array<{ id: PaymentStage; label: string; state: MilestoneState }>;
  /** Plain-language line for the current stage: what the customer sees now. */
  headline: string;
  /** One sentence on what happens next, so the wait has an end in sight. */
  detail: string;
  /** Confirmations seen, and how many are needed, while confirming. */
  confirmations?: { seen: number; required: number };
  /** Fraction of the invoice covered, 0..1, while awaiting a deposit. */
  funded?: number;
  /** Coin units BTCPay has received, once it has seen the transaction. */
  paidXmr?: number;
  /** Monero transaction id, for the public explorer link. */
  transactionId?: string | null;
  /**
   * Where the confirmation count came from. BTCPay owns settlement; the chain
   * read only fills a number BTCPay declines to send. Naming the source keeps
   * the panel honest about which is which.
   */
  confirmationsFrom?: "btcpay" | "network";
  /**
   * Whether the address and QR card still has a job to do.
   *
   * True only while the payment awaits money. The moment the transaction is
   * confirmed as sent the address is spent, and the card becomes clutter in
   * front of the status the customer is watching. The failed stages hide it for
   * a sharper reason: settlement is final, so that address can no longer credit
   * anything, and leaving it on screen invites someone to send money into it.
   */
  showPaymentDetails: boolean;
}

export type MilestoneState = "done" | "current" | "pending" | "failed";

/**
 * What the rail reports about one purchase, already parsed at its boundary.
 *
 * `invoiceStatus` is BTCPay's lifecycle word; the rest is the XMR method's own
 * detail. Every field is optional because an unreachable relay must degrade to
 * "still waiting", not to a wrong stage.
 */
export interface PaymentReading {
  /** BTCPay invoice status: New | Processing | Settled | Expired | Invalid. */
  invoiceStatus?: string | null;
  /** Our own purchase status, which outlives the invoice's. */
  purchaseStatus: "pending" | "confirmed" | "expired" | "underpaid";
  /** Coin units received for the XMR method. */
  paidXmr?: number | null;
  /** Monero transaction id, for the explorer link while confirming. */
  transactionId?: string | null;
  /** Coin units the invoice asks for. */
  amountXmr?: number | null;
  /** Confirmations the chain has given the payment, if any. */
  confirmations?: number | null;
  /** Confirmations the store requires before settling. */
  requiredConfirmations?: number | null;
  /** The chain tip, when it came from the explorer rather than BTCPay. */
  chainHeight?: number | null;
}

const MILESTONE_LABELS: Record<PaymentStage, string> = {
  "awaiting-payment": "Send your Monero",
  confirming: "Confirming on the network",
  credited: "Time credited",
  underpaid: "Payment too small",
  expired: "Payment window closed",
};

/**
 * The order milestones appear in. Underpaid and expired replace the last two
 * rather than appending, because a failed payment never reaches "credited" and
 * showing it as a pending future step would be a lie.
 */
const ORDER: PaymentStage[] = ["awaiting-payment", "confirming", "credited"];

/**
 * Derive the stage from what the rail reports.
 *
 * Precedence is deliberate: a final purchase status wins over any in-flight
 * invoice reading, because our own record is written once and does not regress,
 * while BTCPay's invoice can still be Processing after we have decided.
 */
export function derivePaymentProgress(reading: PaymentReading): PaymentProgress {
  const paid = Number.isFinite(reading.paidXmr as number) ? (reading.paidXmr as number) : 0;
  const amount = Number.isFinite(reading.amountXmr as number) ? (reading.amountXmr as number) : 0;
  // Whether BTCPay reported a count at all. Zero is a real answer ("seen, no
  // blocks yet"); absent is not, and the two must not render the same.
  const confirmations = typeof reading.confirmations === "number" && Number.isFinite(reading.confirmations);
  const seen = confirmations ? (reading.confirmations as number) : 0;
  const required =
    Number.isFinite(reading.requiredConfirmations as number) && (reading.requiredConfirmations as number) > 0
      ? (reading.requiredConfirmations as number)
      : null;

  // A terminal purchase status is the shop's own decision and outranks the invoice.
  if (reading.purchaseStatus === "confirmed") {
    return terminal("credited", "credited", reading);
  }
  if (reading.purchaseStatus === "underpaid") {
    return terminal("underpaid", "underpaid", reading);
  }
  if (reading.purchaseStatus === "expired") {
    return terminal("expired", "expired", reading);
  }
  if (reading.invoiceStatus === "Invalid") {
    return terminal("expired", "expired", reading);
  }

  // A part payment is neither "waiting for your payment" nor "confirming": money
  // arrived and the amount is still short. Decided before the deposit branch,
  // because `paid > 0` alone would claim the invoice is settling.
  const funded = amount > 0 ? Math.max(0, Math.min(1, paid / amount)) : 0;
  if (amount > 0 && paid > 0 && paid < amount) {
    const remaining = amount - paid;
    return {
      stage: "awaiting-payment",
      milestones: milestonesFor("awaiting-payment"),
      headline: `Part of the payment received, ${Math.round(funded * 100)}% of the amount`,
      showPaymentDetails: true,
      detail:
        `Send the remaining ≈ ${remaining.toLocaleString("en-US", { maximumFractionDigits: 8 })} XMR to the same address. ` +
        "A short payment is not credited, so the full amount has to arrive.",
      funded,
    };
  }

  // A deposit BTCPay has seen moves the payment into confirming, even before the
  // chain reports a confirmation count: the transaction exists and is what the
  // customer is now waiting on. A confirmation count settles it on its own.
  const deposited = paid > 0 || seen > 0 || reading.invoiceStatus === "Processing";
  if (deposited) {
    return {
      stage: "confirming",
      milestones: milestonesFor("confirming"),
      // Only claim a count when BTCPay actually reported one. `confirmations`
      // is absent from the Monero plugin's API payload even while its own UI
      // shows the count, so "0 of 10" would assert something we do not know.
      headline: required
        ? confirmations
          ? `Payment received, ${Math.min(seen, required)} of ${required} confirmations`
          : `Payment received, waiting for ${required} confirmations`
        : "Payment received, confirming on the network",
      detail: required
        ? `Monero blocks are roughly 2 minutes apart. Time is credited after ${required} confirmations.`
        : "Time is credited as soon as the network confirms the transaction.",
      confirmations: required && confirmations ? { seen: Math.min(seen, required), required } : undefined,
      // The card is hidden from here on, so the amount it carried is repeated
      // here: the customer must not lose the record of what they sent.
      paidXmr: paid > 0 ? paid : undefined,
      // The explorer link is the customer's own evidence: it advances per block
      // even if our poll is a few seconds behind, and it needs no trust in us.
      transactionId: reading.transactionId ?? undefined,
      confirmationsFrom: confirmations ? (reading.chainHeight ? "network" : "btcpay") : undefined,
      showPaymentDetails: false,
    };
  }

  return {
    stage: "awaiting-payment",
    milestones: milestonesFor("awaiting-payment"),
    headline: "Waiting for your payment",
    detail:
      "Send the exact amount to the address below. This screen updates by itself once the transaction reaches the network.",
    funded,
    showPaymentDetails: true,
  };
}

/**
 * The count to show on a settled receipt.
 *
 * A settled payment is fully confirmed by definition, so a reported count of
 * zero there would be wrong; fall back to the store's threshold, which is what
 * BTCPay waited for.
 */
function finalConfirmations(
  reading: PaymentReading,
): { seen: number; required: number } | undefined {
  const required =
    typeof reading.requiredConfirmations === "number" && reading.requiredConfirmations > 0
      ? reading.requiredConfirmations
      : null;
  if (required === null) return undefined;
  // Settled means the threshold was met, so the receipt reads "10 of 10" whatever
  // the last poll happened to catch.
  return { seen: required, required };
}

function terminal(
  stage: PaymentStage,
  milestone: PaymentStage,
  reading?: PaymentReading,
): PaymentProgress {
  const all = milestonesFor(stage);
  const failed = stage === "underpaid" || stage === "expired";
  return {
    stage,
    milestones: all.map((m) =>
      m.id === milestone ? { ...m, state: failed ? "failed" : "done" } : m,
    ),
    headline:
      stage === "credited"
        ? "Payment confirmed, time credited"
        : stage === "underpaid"
          ? "Payment was below the amount due"
          : "The payment window closed",
    detail:
      stage === "credited"
        ? "Your balance is updated. Nothing else is needed."
        : stage === "underpaid"
          ? "BTCPay settles only payments that cover the amount. Start a new purchase to try again."
          : "No deposit was seen before the invoice expired. No charge was made.",
    confirmations:
      stage === "credited" && reading
        ? finalConfirmations(reading)
        : undefined,
    // The receipt keeps the transaction and its final count. A settlement is
    // exactly when someone looks back to check what they paid, and dropping these
    // here was the gap that made the panel feel empty after success.
    transactionId: reading?.transactionId ?? undefined,
    paidXmr: reading && Number(reading.paidXmr) > 0 ? Number(reading.paidXmr) : undefined,
    confirmationsFrom:
      typeof reading?.confirmations === "number" ? (reading.chainHeight ? "network" : "btcpay") : undefined,
    // Every terminal stage hides the card. For "credited" the address is spent;
    // for the failures it is dead, and a dead address that still accepts funds
    // is a trap rather than a convenience.
    showPaymentDetails: false,
  };
}

/** The ordered milestone list for a stage, with exactly one current/failed step. */
function milestonesFor(current: PaymentStage): PaymentProgress["milestones"] {
  const failed = current === "underpaid" || current === "expired";
  const list: PaymentProgress["milestones"] = ORDER.map((id) => ({
    id,
    label: MILESTONE_LABELS[id],
    state: "pending" as MilestoneState,
  }));

  if (failed) {
    // Replace the terminal step with the failure, so the ladder never shows a
    // "credited" row that can no longer happen.
    return [
      { id: "awaiting-payment", label: MILESTONE_LABELS["awaiting-payment"], state: "done" },
      { id: "confirming", label: MILESTONE_LABELS["confirming"], state: "done" },
      { id: current, label: MILESTONE_LABELS[current], state: "failed" },
    ];
  }

  const index = ORDER.indexOf(current);
  return list.map((m, i) => ({
    ...m,
    state: i < index ? "done" : i === index ? "current" : "pending",
  }));
}
