import { logger } from "@/lib/logger";
import { confirmPurchase, getPurchase } from "@/lib/purchases";
import { verifyBtcpaySignature } from "@/lib/btcpay";
import { track } from "@/lib/telemetry";

/**
 * BTCPay Server webhook receiver (Monero invoices).
 *
 * Contract: BTCPay POSTs an event body with `BTCPay-Sig: sha256=<hex>`, the
 * HMAC-SHA256 of the raw body keyed by the store's webhook secret. Events are
 * at-least-once, so crediting goes through the idempotent confirmPurchase.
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

  let event: { type?: string; invoiceId?: string; metadata?: { orderId?: string }; amount?: string | number };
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

  const purchase = await getPurchase(purchaseId);
  if (!purchase) return new Response("unknown invoice", { status: 400 });

  // The invoice was created for the purchase price; credit only when the
  // settled amount covers it. BTCPay reports the invoice amount in the store
  // currency (USD), matching amount_usd_cents.
  const settledUsdCents =
    event.amount === undefined || event.amount === null
      ? undefined
      : Math.round(Number(event.amount) * 100);
  // attachCharge already stored the invoice id in gateway_ref. confirmPurchase
  // writes its second argument there, so pass the stored id rather than a
  // prefixed copy; reconciliation reads that column to poll the invoice.
  const result = await confirmPurchase(
    purchaseId,
    purchase.gateway_ref ?? `btcpay:${event.invoiceId ?? ""}`,
    Number.isFinite(settledUsdCents) ? settledUsdCents : undefined,
  );
  if (result?.credited) {
    track("purchase.credited", {
      "app.user.id": result.userId,
      "app.purchase.id": purchaseId,
      "app.purchase.coin": purchase.coin,
      "app.purchase.rail": "btcpay",
      "app.purchase.secs": result.seconds,
    });
  }
  return new Response("ok", { status: 200 });
}
