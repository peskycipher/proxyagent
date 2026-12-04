import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUser, unauthorized } from "@/lib/route-session";
import { convertUsdToCoin, createCharge, getQrcode, payoutWalletFor, purchasableCoins } from "@/lib/gateway";
import {
  BTCPAY_COINS,
  btcpayConfig,
  coinAmountFromPaymentMethod,
  createInvoice,
  invoicePaymentMethods,
} from "@/lib/btcpay";
import { createPurchase, attachCharge } from "@/lib/purchases";
import { tierFor } from "@/lib/pricing";
import { logger } from "@/lib/logger";
import { track } from "@/lib/telemetry";
import { randomBytes } from "node:crypto";

const bodySchema = z.object({
  hours: z.number().int(),
  coin: z.string().regex(/^[a-z0-9_]+$/),
});

export async function POST(req: Request) {
  const user = await requireUser();
  if (!user) return unauthorized();
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid request" }, { status: 400 });
  const { hours, coin } = parsed.data;

  try {
    tierFor(hours); // throws on unknown tiers
  } catch {
    return NextResponse.json({ error: "unknown block size" }, { status: 400 });
  }

  // A coin the shop does not offer is not purchasable even when its wallet is
  // configured: the picker is the visible surface, this is the enforceable one.
  if (!purchasableCoins().includes(coin)) {
    return NextResponse.json({ error: "coin not supported" }, { status: 400 });
  }

  // One rail per coin: BTCPay pays XMR, CryptAPI pays everything else and
  // needs a payout wallet from the environment.
  const viaBtcpay = BTCPAY_COINS.includes(coin);
  const payout = viaBtcpay ? null : payoutWalletFor(coin);
  if (viaBtcpay ? !btcpayConfig() : !payout) {
    return NextResponse.json({ error: "coin not supported" }, { status: 400 });
  }

  // CryptAPI best practice: generate the unguessable nonce before creating the
  // purchase, store it with the order, and embed it in the callback URL — the
  // webhook handler rejects callbacks whose nonce doesn't match what we stored.
  const nonce = randomBytes(16).toString("hex");
  const purchase = await createPurchase(user.id, hours, coin, nonce);

  track("purchase.created", {
    "app.user.id": user.id,
    "app.purchase.id": purchase.id,
    "app.purchase.hours": hours,
    "app.purchase.coin": coin,
    "app.purchase.usd_cents": purchase.amount_usd_cents,
  });

  // Unique callback URL (CryptAPI treats it as the charge id) carrying our
  // secret path segment + invoice id + one-time nonce, echoed back in callbacks.
  // CryptAPI rejects non-public callback hosts ("Callback URL malformed"), so a
  // missing/mis-set BASE_URL must fail loudly here rather than 400 downstream.
  const base = process.env.BASE_URL || "";
  if (!/^https:\/\//.test(base)) {
    return NextResponse.json(
      { error: "gateway misconfigured: BASE_URL must be an https:// public URL" },
      { status: 500 }
    );
  }
  const secret = process.env.GATEWAY_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "gateway not configured" }, { status: 500 });
  const callbackUrl = `${base}/api/webhooks/gateway/${secret}?invoice=${encodeURIComponent(purchase.id)}&nonce=${nonce}`;

  if (viaBtcpay) {
    const cfg = btcpayConfig();
    if (!cfg) return NextResponse.json({ error: "coin not supported" }, { status: 400 });
    try {
      const invoice = await createInvoice(purchase.amount_usd_cents, {
        purchaseId: purchase.id,
        redirectUrl: `${base}/portal`,
        cfg,
      });
      // BTCPay assigns the address; read it back so the panel shows one
      // address with the exact amount, exactly like the CryptAPI path. The
      // payment-method amount is already in coin units; `due` is the same
      // figure when nothing has been paid yet, so prefer it when present.
      const [method] = await invoicePaymentMethods(cfg, invoice.id, coin);
      if (!method) throw new Error(`no ${coin.toUpperCase()} payment method on the invoice`);
      const coinAmount = coinAmountFromPaymentMethod(method.due || method.amount);
      if (coinAmount <= 0) throw new Error(`btcpay returned no ${coin.toUpperCase()} amount to pay`);
      await attachCharge(purchase.id, method.destination, invoice.id);
      // Monero has no address QR endpoint here; the address is the payload.
      return NextResponse.json({
        purchaseId: purchase.id,
        addressIn: method.destination,
        amountUsdCents: purchase.amount_usd_cents,
        seconds: purchase.seconds,
        minimumTransactionCoin: 0,
        qrCode: null,
        coinAmount,
      });
    } catch (e) {
      logger.error("btcpay invoice failed", { error: (e as Error).message });
      return NextResponse.json({ error: "payment gateway error — try again" }, { status: 502 });
    }
  }

  try {
    if (!payout) return NextResponse.json({ error: "coin not supported" }, { status: 400 });
    const charge = await createCharge({ coin, payoutAddress: payout, callbackUrl });
    await attachCharge(purchase.id, charge.addressIn);
    // CryptAPI best practice (ecommerce flow): show the USD price converted to
    // the selected coin so the user knows how much to transfer. Non-fatal.
    const coinAmount = await convertUsdToCoin(coin, purchase.amount_usd_cents / 100);
    // CryptAPI best practice: verify the converted amount clears the network
    // minimum — payments below it are ignored and the funds are lost.
    if (
      coinAmount !== null &&
      charge.minimumTransactionCoin > 0 &&
      coinAmount < charge.minimumTransactionCoin
    ) {
      return NextResponse.json(
        {
          error:
            `amount below network minimum for ${coin} — need at least ` +
            `${charge.minimumTransactionCoin} ${coin.toUpperCase()}, try a different coin`,
        },
        { status: 400 },
      );
    }
    // CryptAPI best practice: show a scannable QR of the deposit address.
    // Non-fatal — if the QR endpoint hiccups the address is still displayed.
    const qr = await getQrcode(coin, charge.addressIn);
    return NextResponse.json({
      purchaseId: purchase.id,
      addressIn: charge.addressIn,
      amountUsdCents: purchase.amount_usd_cents,
      seconds: purchase.seconds,
      minimumTransactionCoin: charge.minimumTransactionCoin,
      qrCode: qr,
      coinAmount,
    });
  } catch (e) {
    // Log the gateway's diagnostic detail server-side only; don't leak
    // upstream internals to the client.
    logger.error("createCharge failed", { error: (e as Error).message });
    return NextResponse.json({ error: "payment gateway error — try again" }, { status: 502 });
  }
}

export async function GET() {
  const user = await requireUser();
  if (!user) return unauthorized();
  return NextResponse.json({ coins: purchasableCoins() });
}
