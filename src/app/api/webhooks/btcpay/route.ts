import { logger } from "@/lib/logger";
import { verifyBtcpaySignature } from "@/lib/btcpay";
import { settle } from "@/lib/settlement";

/**
 * BTCPay Server webhook receiver (Monero invoices).
 *
 * Contract: BTCPay POSTs an event body with `BTCPay-Sig: sha256=<hex>`, the
 * HMAC-SHA256 of the raw body keyed by the store's webhook secret. Events are
 * at-least-once, so crediting goes through the idempotent settlement module.
 *
 * Only InvoiceSettled credits. InvoicePaymentSettled fires per payment method
 * and InvoiceExpired closes an unpaid invoice; both leave the status untouched.
 *
 * The purchase id travels as the invoice's `metadata.orderId`, set when the
 * invoice is created, so the receiver never trusts a client-supplied id.
 */
export async function POST(req: Request): Promise<Response> {
  const raw = await req.text();
  if (!verifyBtcpaySignature(raw, req.headers.get("btcpay-sig"))) {
    logger.error("btcpay webhook signature verification failed");
    return new Response("unauthorized", { status: 401 });
  }

  let event: { type?: string; invoiceId?: string; metadata?: { orderId?: string } };
  try {
    event = JSON.parse(raw) as typeof event;
  } catch {
    return new Response("bad request", { status: 400 });
  }

  const purchaseId = event.metadata?.orderId;
  if (!purchaseId) {
    // Not one of ours; acknowledge so BTCPay stops retrying.
    return new Response("ok", { status: 200 });
  }

  // InvoiceProcessing fires at zero confirmations and can regress to New or
  // Invalid, so it must not credit. Only InvoiceSettled is final.
  if (event.type !== "InvoiceSettled") {
    return new Response("ok", { status: 200 });
  }

  // The webhook payload carries no amount: WebhookInvoiceEvent is
  // { storeId, invoiceId, metadata } plus the settled extras `manuallyMarked`
  // and `overPaid`. An earlier version read `event.amount`, which never
  // exists, so the underpayment guard was dead code. BTCPay reaches
  // InvoiceSettled only after its own minimum-net-due check (tolerance from
  // the store), so trust the gate and record the invoice id as the reference.
  const outcome = await settle({
    purchaseId,
    reference: event.invoiceId ?? purchaseId,
  });
  if (outcome.status === "not-found") {
    return new Response("unknown invoice", { status: 400 });
  }
  return new Response("ok", { status: 200 });
}
