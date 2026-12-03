import { createHmac, timingSafeEqual } from "node:crypto";
import { logger } from "@/lib/logger";

/**
 * BTCPay Server Greenfield API, used for the coins its store accepts (XMR via
 * the Monero plugin). CryptAPI stays the rail for every other coin.
 *
 * Contract (BTCPayServer 2.x, /api/v1):
 * - POST /stores/{storeId}/invoices     -> { id, checkoutLink, ... }
 * - GET  /invoices/{invoiceId}/payment-methods -> [{ destination, amount, ... }]
 *
 * An invoice is the charge: BTCPay prices it in the store currency, and the
 * payment method answers with the deposit address and the exact crypto amount.
 *
 * Transport. The BTCPay server is reachable only over Tor, at its onion
 * address. The Worker runtime cannot open a Tor circuit: workerd has no SOCKS
 * client and cannot resolve a `.onion` name. The deployed app therefore talks
 * to a relay on the Tor side (BTCPAY_URL is the relay's https endpoint), and the
 * relay forwards to the onion. Local tooling calls the onion directly through
 * Tor; see scripts/btcpay-store.sh.
 *
 * Config refuses an onion base URL in a runtime that cannot reach it, so a
 * misconfiguration fails at startup instead of at the first purchase.
 *
 * Env:
 *   BTCPAY_URL        the Tor-side relay, e.g. https://btcpay-relay.example
 *   BTCPAY_STORE_ID   store id (not the store name)
 *   BTCPAY_API_KEY    API key with btcpay.store.cancreateinvoice +
 *                     btcpay.store.canviewinvoices
 *   BTCPAY_WEBHOOK_SECRET  the store's webhook secret (HMAC-SHA256)
 */

export interface BtcpayConfig {
  baseUrl: string;
  storeId: string;
  apiKey: string;
  /** Credential for the Tor relay, when BTCPAY_URL points at one. */
  relayToken?: string;
}

/** True when the URL names a Tor hidden service. */
export function isOnionUrl(url: string): boolean {
  try {
    return new URL(url).hostname.endsWith(".onion");
  } catch {
    return false;
  }
}

/**
 * Config when this deployment can create BTCPay invoices, else null.
 *
 * An onion base URL is treated as unconfigured: this module runs where no Tor
 * client exists, so accepting it would fail at the first request. Returning
 * null hides XMR from the picker instead of throwing, because a bad
 * BTCPAY_URL must not take down the coin list for every other coin. The relay
 * URL goes here; the onion belongs in the relay's config.
 *
 * BTCPAY_RELAY_TOKEN is the relay's own credential, sent as x-relay-token. It
 * is separate from BTCPAY_API_KEY so the relay never holds the store key.
 */
export function btcpayConfig(): BtcpayConfig | null {
  const baseUrl = (process.env.BTCPAY_URL || "").replace(/\/$/, "");
  const storeId = process.env.BTCPAY_STORE_ID;
  const apiKey = process.env.BTCPAY_API_KEY;
  if (!baseUrl || !storeId || !apiKey) return null;
  if (isOnionUrl(baseUrl)) {
    logger.error("BTCPAY_URL is a .onion address; this runtime cannot reach Tor", {
      hint: "point BTCPAY_URL at the Tor-side relay",
    });
    return null;
  }
  const relayToken = process.env.BTCPAY_RELAY_TOKEN || undefined;
  return { baseUrl, storeId, apiKey, ...(relayToken ? { relayToken } : {}) };
}

/** Coins paid through BTCPay rather than CryptAPI. */
export const BTCPAY_COINS: readonly string[] = ["xmr"];

export interface BtcpayInvoice {
  /** BTCPay invoice id — stored as the purchase's gateway reference. */
  id: string;
  /** Hosted checkout page; the payment details are read from the API instead. */
  checkoutLink: string;
}

/**
 * Request budget for one BTCPay call. Every call pays a Tor circuit to the
 * onion: a cold `/api/v1/health` through the relay measured 10.6 s, and a warm
 * invoice POST 1.5 s. The old 15 s left no room for a cold circuit, so the
 * first purchase after an idle period could abort while BTCPay was still
 * answering. 60 s matches the relay's own upstream timeout and keeps the
 * error the relay's, not ours. Override with BTCPAY_TIMEOUT_MS.
 */
export function btcpayTimeoutMs(): number {
  const configured = Number(process.env.BTCPAY_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 60_000;
}

async function btcpayFetch(
  cfg: BtcpayConfig,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  return fetch(`${cfg.baseUrl}${path}`, {
    ...init,
    headers: {
      Authorization: `token ${cfg.apiKey}`,
      ...(cfg.relayToken ? { "x-relay-token": cfg.relayToken } : {}),
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
    signal: AbortSignal.timeout(btcpayTimeoutMs()),
  });
}

/**
 * Create an invoice for `amountUsdCents`. BTCPay converts to the store's
 * currency itself, so pass USD only when the store is priced in USD.
 */
export async function createInvoice(
  amountUsdCents: number,
  opts: { purchaseId: string; redirectUrl: string; cfg?: BtcpayConfig },
): Promise<BtcpayInvoice> {
  const cfg = opts.cfg ?? btcpayConfig();
  if (!cfg) throw new Error("BTCPay is not configured");
  if (!Number.isInteger(amountUsdCents) || amountUsdCents <= 0) {
    throw new Error(`invalid invoice amount: ${amountUsdCents}`);
  }
  const res = await btcpayFetch(cfg, `/api/v1/stores/${encodeURIComponent(cfg.storeId)}/invoices`, {
    method: "POST",
    body: JSON.stringify({
      amount: (amountUsdCents / 100).toFixed(2),
      currency: "USD",
      metadata: { orderId: opts.purchaseId },
      checkout: {
        redirectURL: opts.redirectUrl,
        // The API supplies the address and amount; the hosted page is a
        // fallback, so no redirect automation is needed.
        redirectAutomatically: false,
      },
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`btcpay invoice failed: ${res.status}${detail ? ` — ${detail.slice(0, 200)}` : ""}`);
  }
  const body = (await res.json()) as { id?: string; checkoutLink?: string };
  if (!body.id || !body.checkoutLink) {
    throw new Error("btcpay invoice response missing id or checkoutLink");
  }
  return { id: body.id, checkoutLink: body.checkoutLink };
}

export interface BtcpayPaymentMethod {
  /** Deposit address for this payment method. */
  destination: string;
  /** Amount to send, in the coin's own units. */
  amount: number;
  /** BTC satoshis, XMR piconero… BTCPay's own unit for this method. */
  amountUnit: string;
  /** "BTC" | "XMR" | … */
  paymentMethod: string;
  /** Present when the invoice has been paid. */
  txid?: string;
}

/**
 * The invoice's payment instructions. BTCPay returns one entry per enabled
 * method; the caller picks the one matching the coin.
 */
export async function invoicePaymentMethods(
  cfg: BtcpayConfig,
  invoiceId: string,
  coin: string,
): Promise<BtcpayPaymentMethod[]> {
  const upper = coin.toUpperCase();
  const res = await btcpayFetch(cfg, `/api/v1/invoices/${encodeURIComponent(invoiceId)}/payment-methods`);
  if (!res.ok) {
    throw new Error(`btcpay payment-methods failed: ${res.status}`);
  }
  const body = (await res.json()) as Array<{
    paymentMethod?: string;
    destination?: string;
    amount?: string | number;
    amountUnit?: string;
    txid?: string;
  }>;
  return (body ?? [])
    .filter((m) => (m.paymentMethod ?? "").toUpperCase() === upper && !!m.destination)
    .map((m) => ({
      destination: String(m.destination),
      amount: Number(m.amount),
      amountUnit: String(m.amountUnit ?? ""),
      paymentMethod: String(m.paymentMethod).toUpperCase(),
      txid: m.txid,
    }));
}

export interface BtcpayInvoiceStatus {
  /** BTCPay's own lifecycle: New, Processing, Settled, Expired, Invalid. */
  status: string;
  /** Amount BTCPay received, in the store currency. */
  amount: string;
}

/** Read an invoice's status, for reconciling a purchase whose webhook was lost. */
export async function invoiceStatus(
  cfg: BtcpayConfig,
  invoiceId: string,
): Promise<BtcpayInvoiceStatus | null> {
  const res = await btcpayFetch(cfg, `/api/v1/stores/${encodeURIComponent(cfg.storeId)}/invoices/${encodeURIComponent(invoiceId)}`);
  if (!res.ok) return null;
  const body = (await res.json()) as { status?: string; amount?: string };
  return body.status ? { status: body.status, amount: String(body.amount ?? "") } : null;
}

/** BTCPay's amount units are the coin's smallest unit; convert to coin units. */
export function amountFromSmallestUnit(amount: number, coin: string): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  // BTCPay reports XMR in piconero (1e-12) and BTC in satoshi (1e-8).
  const decimals = coin === "xmr" ? 12 : 8;
  return amount / 10 ** decimals;
}

/**
 * Verify a BTCPay webhook: HMAC-SHA256 of the raw body with the store's webhook
 * secret, delivered in the `BTCPay-Sig` header as `sha256=<hex>`.
 */
export function verifyBtcpaySignature(
  rawBody: string,
  header: string | null,
  secret: string | null = process.env.BTCPAY_WEBHOOK_SECRET ?? null,
): boolean {
  if (!header || !secret) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  const a = Buffer.from(header.trim());
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
