import { NextResponse } from "next/server";
import { requireUser, unauthorized } from "@/lib/route-session";
import { getPurchase } from "@/lib/purchases";
import { reconcilePurchase } from "@/lib/reconcile";
import { BTCPAY_COINS, btcpayConfig, invoiceStatus } from "@/lib/btcpay";
import { derivePaymentProgress, type PaymentReading } from "@/lib/payment-progress";
import { readConfirmations } from "@/lib/confirmation-count";
import { logger } from "@/lib/logger";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser();
  if (!user) return unauthorized();
  const { id } = await params;
  let purchase = await getPurchase(id);
  if (!purchase || purchase.user_id !== user.id) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  // Webhook-loss reconciliation (CryptAPI logs endpoint as backup to webhooks):
  // best effort on stale pending purchases; failures leave the status as-is.
  if (purchase.status === "pending") {
    try {
      await reconcilePurchase(purchase.id);
      purchase = (await getPurchase(id)) ?? purchase;
    } catch (e) {
      logger.error("reconcile failed", { id, error: (e as Error).message });
    }
  }
  // The progress payload. A pending XMR purchase asks BTCPay what it knows so
  // the screen can name a stage; any failure degrades to the stage our own
  // record implies, never to a wrong one.
  const reading: PaymentReading = { purchaseStatus: purchase.status };
  const isXmr = BTCPAY_COINS.includes(purchase.coin) && !!purchase.gateway_ref;
  if (isXmr) {
    const cfg = btcpayConfig();
    if (cfg) {
      // Read even for a final purchase: the XMR amount and the overpaid figure
      // belong on the receipt, not only on the in-flight screen.
      const invoice = await invoiceStatus(cfg, purchase.gateway_ref!).catch(() => null);
      if (invoice) {
        reading.invoiceStatus = invoice.status;
        reading.paidXmr = invoice.paidXmr;
        reading.amountXmr = invoice.amountXmr;
        reading.confirmations = invoice.confirmations;
        reading.transactionId = invoice.transactionId;

        // BTCPay stores the confirmation count and never serialises it, so when
        // it reports none and a transaction exists, read the chain itself. The
        // call takes the txid this server already resolved from our own invoice,
        // so nothing from the request reaches a third-party URL.
        if (reading.confirmations === null && invoice.transactionId) {
          const chain = await readConfirmations(invoice.transactionId);
          if (chain) {
            reading.confirmations = chain.confirmations;
            reading.chainHeight = chain.chainHeight;
          }
        }
        reading.requiredConfirmations = invoice.requiredConfirmations;
      }
    }
  }

  return NextResponse.json({
    status: purchase.status,
    addressIn: purchase.address_in,
    amountUsdCents: purchase.amount_usd_cents,
    seconds: purchase.seconds,
    progress: derivePaymentProgress(reading),
  });
}
