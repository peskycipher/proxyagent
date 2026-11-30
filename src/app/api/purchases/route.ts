import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUser, unauthorized } from "@/lib/route-session";
import { acceptedCoins, convertUsdToCoin, createCharge, getQrcode, payoutWalletFor } from "@/lib/gateway";
import { createPurchase, attachCharge, GpuPriceUnavailableError } from "@/lib/purchases";
import { tierFor } from "@/lib/pricing";
import { clusterById } from "@/lib/gpu/catalog";
import { logger } from "@/lib/logger";
import { track } from "@/lib/telemetry";
import { randomBytes } from "node:crypto";

const bodySchema = z.object({
  hours: z.number().int(),
  coin: z.string().regex(/^[a-z0-9_]+$/),
  /** Per-GPU credit pack cluster (shared-pod purchase when absent). */
  clusterId: z.string().regex(/^[a-z0-9]{3,32}$/).optional(),
  /** The My GPU model selected in the My GPU modal — served by auto-rent. */
  modelId: z.string().regex(/^[a-z0-9._-]{4,64}$/).optional(),
  /** Start the rental as soon as the payment confirms. Off by default: buying
   *  hours must not begin billing a box the buyer never asked to run. */
  autorent: z.boolean().optional(),
});

export async function POST(req: Request) {
  const user = await requireUser();
  if (!user) return unauthorized();
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid request" }, { status: 400 });
  const { hours, coin, clusterId, modelId, autorent } = parsed.data;
  if (clusterId && !clusterById(clusterId)) {
    return NextResponse.json({ error: "unknown cluster" }, { status: 400 });
  }

  try {
    tierFor(hours); // throws on unknown tiers
  } catch {
    return NextResponse.json({ error: "unknown block size" }, { status: 400 });
  }

  const payout = payoutWalletFor(coin);
  if (!payout) {
    return NextResponse.json({ error: "coin not supported" }, { status: 400 });
  }

  // CryptAPI best practice: generate the unguessable nonce before creating the
  // purchase, store it with the order, and embed it in the callback URL — the
  // webhook handler rejects callbacks whose nonce doesn't match what we stored.
  const nonce = randomBytes(16).toString("hex");
  let purchase;
  try {
    purchase = await createPurchase(user.id, hours, coin, nonce, clusterId, modelId, autorent);
  } catch (e) {
    // Unpriced market: createPurchase inserts nothing and charges nothing —
    // no catalog estimate is ever charged for a per-GPU pack.
    if (e instanceof GpuPriceUnavailableError) {
      return NextResponse.json(
        { error: "live GPU price is unavailable right now — try again later" },
        { status: 503 },
      );
    }
    throw e;
  }

  track("purchase.created", {
    "app.user.id": user.id,
    "app.purchase.id": purchase.id,
    "app.purchase.hours": hours,
    "app.purchase.coin": coin,
    "app.purchase.usd_cents": purchase.amount_usd_cents,
    "app.purchase.cluster": clusterId ?? "shared",
    "app.gpu.model": purchase.model_id ?? "cluster_default",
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

  try {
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
  return NextResponse.json({ coins: acceptedCoins() });
}
