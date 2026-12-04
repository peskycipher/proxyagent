import { describe, it, expect } from "vitest";
import { derivePaymentProgress, type PaymentReading } from "@/lib/payment-progress";

/**
 * The customer's question after sending XMR is "did it arrive, and what am I
 * waiting for". These assert the answer each reading produces: the stage, and
 * the words that reach the screen. They are derived from the requirement, not
 * from the implementation's internals, so a refactor that keeps the answer
 * keeps the tests green.
 */
const pending = (over: Partial<PaymentReading> = {}): PaymentReading => ({
  purchaseStatus: "pending",
  ...over,
});

describe("payment progress", () => {
  it("keeps the address on screen only while it can still be paid", () => {
    // The card is the instruction. Before money arrives it is the whole point.
    expect(
      derivePaymentProgress(pending({ amountXmr: 1, paidXmr: 0 })).showPaymentDetails,
    ).toBe(true);
    // A part payment still needs the same address to top up.
    expect(
      derivePaymentProgress(pending({ amountXmr: 1, paidXmr: 0.25 })).showPaymentDetails,
    ).toBe(true);
  });

  it("hides the address the moment the transaction is confirmed as sent", () => {
    // Once BTCPay has seen the transaction the address is spent, and the card
    // would sit in front of the status the customer is actually watching.
    expect(
      derivePaymentProgress(pending({ invoiceStatus: "Processing" })).showPaymentDetails,
    ).toBe(false);
    expect(
      derivePaymentProgress(pending({ paidXmr: 1, amountXmr: 1, confirmations: 3, requiredConfirmations: 10 }))
        .showPaymentDetails,
    ).toBe(false);
  });

  it("hides a dead address rather than leaving it payable", () => {
    // Settlement is final. An expired or underpaid invoice cannot credit another
    // payment, so showing its address invites someone to send money into a void.
    for (const status of ["expired", "underpaid", "confirmed"] as const) {
      expect(
        derivePaymentProgress({ purchaseStatus: status }).showPaymentDetails,
        `a ${status} payment still offered an address`,
      ).toBe(false);
    }
  });

  it("repeats the amount sent once the card is gone", () => {
    // The card carried the amount as well as the address. Hiding it must not
    // erase the record of what the customer paid.
    const confirming = derivePaymentProgress(pending({ paidXmr: 0.0125, confirmations: 2, requiredConfirmations: 10 }));
    expect(confirming.showPaymentDetails).toBe(false);
    expect(confirming.paidXmr).toBe(0.0125);
  });

  it("waits for a deposit before claiming anything was received", () => {
    const p = derivePaymentProgress(pending({ amountXmr: 0.0125, paidXmr: 0, invoiceStatus: "New" }));
    expect(p.stage).toBe("awaiting-payment");
    expect(p.headline).toBe("Waiting for your payment");
    // No confirmation count can be shown before a transaction exists.
    expect(p.confirmations).toBeUndefined();
    // And the steps ahead are not yet claimed as done.
    expect(p.milestones.map((m) => m.state)).toEqual(["current", "pending", "pending"]);
  });

  it("shows seen-out-of-required once the network has the transaction", () => {
    const p = derivePaymentProgress(
      pending({ amountXmr: 0.0125, paidXmr: 0.0125, invoiceStatus: "Processing", confirmations: 3, requiredConfirmations: 10 }),
    );
    expect(p.stage).toBe("confirming");
    expect(p.headline).toBe("Payment received, 3 of 10 confirmations");
    expect(p.confirmations).toEqual({ seen: 3, required: 10 });
  });

  it("does not claim a count BTCPay did not report", () => {
    // The Monero plugin's API omits the confirmation count even while BTCPay's
    // own UI shows it. Rendering "0 of 10" would assert the chain has confirmed
    // nothing, which is a different claim from "we were not told".
    const unknown = derivePaymentProgress(
      pending({ invoiceStatus: "Processing", requiredConfirmations: 10 }),
    );
    expect(unknown.stage).toBe("confirming");
    expect(unknown.headline).toBe("Payment received, waiting for 10 confirmations");
    expect(unknown.confirmations).toBeUndefined();

    // A reported zero is a real answer and does show as 0.
    const zero = derivePaymentProgress(
      pending({ invoiceStatus: "Processing", confirmations: 0, requiredConfirmations: 10 }),
    );
    expect(zero.headline).toBe("Payment received, 0 of 10 confirmations");
    expect(zero.confirmations).toEqual({ seen: 0, required: 10 });
  });

  it("moves to confirming on BTCPay's word alone, before it reports an amount", () => {
    // BTCPay flips the invoice to Processing the moment it sees the transaction,
    // and reports the amount only after indexing it. Reading only `paidXmr`
    // would leave the customer on "waiting for your payment" with their money
    // already in the wallet -- the exact confusion this feature removes.
    const p = derivePaymentProgress(pending({ invoiceStatus: "Processing" }));
    expect(p.stage).toBe("confirming");
    expect(p.headline).toBe("Payment received, confirming on the network");
  });

  it("moves to confirming on a reported amount even when the invoice status lags", () => {
    // The other direction: a paid method with the invoice still New. The money
    // is what matters, not the label that has not caught up yet.
    const p = derivePaymentProgress(pending({ paidXmr: 0.0125, amountXmr: 0.0125, invoiceStatus: "New" }));
    expect(p.stage).toBe("confirming");
  });

  it("never shows more confirmations than the store asks for", () => {
    const p = derivePaymentProgress(pending({ confirmations: 40, requiredConfirmations: 10 }));
    expect(p.confirmations).toEqual({ seen: 10, required: 10 });
  });

  it("credits when our own record says confirmed, whatever BTCPay still reports", () => {
    // Our status is written once and cannot regress; the invoice may lag.
    const p = derivePaymentProgress({
      purchaseStatus: "confirmed",
      invoiceStatus: "Processing",
    });
    expect(p.stage).toBe("credited");
    expect(p.headline).toBe("Payment confirmed, time credited");
    expect(p.milestones.map((m) => m.state)).toEqual(["done", "done", "done"]);
  });

  it("keeps the transaction and the final count on a settled receipt", () => {
    // Settlement is when someone looks back at what they paid. Dropping the txid
    // and the count here left the panel empty at the moment it mattered most.
    const txid = "501b3b0a50498ecccb0a1521016fcc2c8fc55b86053cd07bdeeba31b90b3fb4f";
    const p = derivePaymentProgress({
      purchaseStatus: "confirmed",
      invoiceStatus: "Settled",
      paidXmr: 0.0125,
      amountXmr: 0.0125,
      confirmations: 10,
      requiredConfirmations: 10,
      transactionId: txid,
    });
    expect(p.stage).toBe("credited");
    expect(p.transactionId).toBe(txid);
    expect(p.confirmations).toEqual({ seen: 10, required: 10 });
    expect(p.paidXmr).toBe(0.0125);
  });

  it("reads a settled count as met even if the last poll lagged", () => {
    // The invoice settled, so the threshold was met. A receipt showing "7 of 10"
    // because a poll missed the last blocks would contradict the settlement.
    const p = derivePaymentProgress({
      purchaseStatus: "confirmed",
      confirmations: 7,
      requiredConfirmations: 10,
    });
    expect(p.confirmations).toEqual({ seen: 10, required: 10 });
  });

  it("marks a failed payment as failed and never shows a credited step", () => {
    for (const [status, stage, headline] of [
      ["underpaid", "underpaid", "Payment was below the amount due"],
      ["expired", "expired", "The payment window closed"],
    ] as const) {
      const p = derivePaymentProgress({ purchaseStatus: status });
      expect(p.stage).toBe(stage);
      expect(p.headline).toBe(headline);
      expect(p.milestones.at(-1)?.state).toBe("failed");
      // A ladder ending in "credited" after a failure would be a lie.
      expect(p.milestones.map((m) => m.label)).not.toContain("Time credited");
    }
  });

  it("shows how much of the invoice has arrived while still waiting", () => {
    const p = derivePaymentProgress(pending({ amountXmr: 1, paidXmr: 0.25 }));
    expect(p.stage).toBe("awaiting-payment");
    expect(p.funded).toBeCloseTo(0.25);
  });

  it("degrades to waiting, never to a wrong stage, when the rail says nothing", () => {
    // An unreachable relay yields an empty reading. Inventing "confirming" from
    // silence would make a customer wait for a confirmation that is not coming.
    const p = derivePaymentProgress(pending());
    expect(p.stage).toBe("awaiting-payment");
    expect(p.headline).toBe("Waiting for your payment");
  });
});
