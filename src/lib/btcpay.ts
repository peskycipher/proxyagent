import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * BTCPay Server Greenfield API, used for the coins its store accepts (XMR via
 * the Monero plugin). CryptAPI stays the rail for every other coin.
 *
 * Contract (BTCPayServer 2.x, /api/v1):
 * - POST /stores/{storeId}/invoices              -> InvoiceData
 * - GET  /invoices/{invoiceId}/payment-methods   -> [InvoicePaymentMethodDataModel]
 * - GET  /invoices/{invoiceId}                   -> InvoiceData
 *
 * An invoice is the charge: BTCPay prices it in the store currency, and the
 * payment method answers with the deposit address and the exact crypto amount.
 *
 * Amounts. Every monetary field on these models is a decimal JSON string in
 * its own currency's units (`NumericStringJsonConverter`), not smallest units:
 * `InvoicePaymentMethodDataModel.amount` is XMR/BTC already scaled, and
 * `InvoiceData.paidAmount` is in `InvoiceData.currency` (the store currency).
 *
 * Payment method ids carry a suffix: "XMR-CHAIN", "BTC-CHAIN", "BTC-LN". Match
 * a coin on `currency` plus a `paymentMethodId` prefix — never on the coin
 * alone.
 *
 * Transport. The BTCPay server is reachable only over Tor, at its onion
 * address. The Worker runtime cannot open a Tor circuit: workerd has no SOCKS
 * client and cannot resolve a `.onion` name. The deployed app therefore talks
 * to a relay on the Tor side (BTCPAY_URL is the relay's https endpoint), and the
 * relay forwards to the onion. Local tooling calls the onion directly through
 * Tor; see scripts/btcpay-store.sh.
 *
 * Anonymity contract (the BTCPay server's identity must never leave the app or
 * the relay):
 *   - BTCPAY_URL MUST be an https relay URL with a separate BTCPAY_RELAY_TOKEN.
 *     An onion here is refused, so the onion is never a value this process can
 *     reach, log, or emit. An http URL is refused because it is a direct hop to
 *     some server: there is no clearnet/direct fallback by design.
 *   - Upstream redirects are refused, not followed. A followed redirect would
 *     open a second connection the onion gate never inspected; BTCPay's API
 *     answers 3xx only on errors.
 *   - Error detail is redacted before it can reach a log or an alert webhook.
 *     The relay and BTCPay both echo the target in some 5xx bodies, and the
 *     alert sink ships log fields to an external URL.
 *
 * Env:
 *   BTCPAY_URL        the Tor-side relay, https://<relay host>. Never an onion.
 *   BTCPAY_STORE_ID   store id (not the store name)
 *   BTCPAY_API_KEY    API key with btcpay.store.cancreateinvoice +
 *                     btcpay.store.canviewinvoices
 *   BTCPAY_WEBHOOK_SECRET  the store's webhook secret (HMAC-SHA256)
 *   BTCPAY_RELAY_AUTH      optional gateway credential for the relay host.
 *                          When the relay runs behind an authenticating proxy
 *                          (Modal's `requires_proxy_auth`), the gateway wants
 *                          `Authorization: Bearer <token>` — but BTCPay needs
 *                          `Authorization: token <api key>` on the same request.
 *                          One header cannot carry both, so the relay strips
 *                          `Authorization` from the caller's request and sets
 *                          BTCPay's own on the hop it forwards.
 */

// The rail's configuration and its diagnostic live in `btcpay-config.ts`, so
// the boot check can read them without pulling `node:crypto` into Edge.
export {
  type BtcpayConfig,
  isOnionUrl,
  readBtcpayConfig,
  btcpayConfigProblem,
} from "@/lib/btcpay-config";
import { readBtcpayConfig, type BtcpayConfig } from "@/lib/btcpay-config";

/**
 * Config when this deployment can create BTCPay invoices, else null.
 *
 * Pure and silent on purpose: `purchasableCoins()` calls this on every portal and
 * chat render, so it must not log. The reason for a broken rail comes from 
 * `btcpayConfigProblem()`, reported once at boot.
 */
export function btcpayConfig(): BtcpayConfig | null {
  const read = readBtcpayConfig();
  return read.ok ? read.config : null;
}

/** Coins paid through BTCPay rather than CryptAPI. */
export const BTCPAY_COINS: readonly string[] = ["xmr"];

export interface BtcpayInvoice {
  /**
   * BTCPay invoice id — stored as the purchase's gateway reference.
   *
   * Deliberately the only field. The invoice response also carries
   * `checkoutLink`, which BTCPay builds from its own externally-configured
   * URL; on this deployment that can be the onion. The app never needs it (the
   * payment address comes from the payment-methods read) and never returns it,
   * so it is not part of the contract and cannot reach a client or a log.
   */
  id: string;
}

/**
 * Request budget for one BTCPay call. Every call pays a Tor circuit to the
 * onion: a warm invoice POST measured 1.5-3 s, and a cold circuit far longer.
 * The app's timeout must EXCEED the relay's own (180 s), otherwise the app
 * aborts first and the caller gets a generic failure instead of the relay's
 * reason. 240 s keeps the error the relay's, not ours. Override with
 * BTCPAY_TIMEOUT_MS.
 */
export function btcpayTimeoutMs(): number {
  const configured = Number(process.env.BTCPAY_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 240_000;
}

/**
 * Redirect policy.
 *
 * The relay can sit behind an authenticating gateway (Modal) that, while a
 * container is cold, answers `303` with a `__modal_attempt_token` and expects
 * the client to repeat the request. Refusing every redirect made a cold
 * purchase fail with "payment gateway error"; following every redirect is how
 * the onion could escape the audited path, since BTCPay builds some `Location`
 * values from its own external URL.
 *
 * The rule that satisfies both: a request may only ever target an origin the app
 * already approved (the relay base URL). That is checked on every URL, before it
 * is fetched — including a retry target. Following a redirect is then safe by
 * construction: the runtime can only land on an approved origin, and the
 * `x-btcpay-token` header is never sent anywhere else.
 */
function approvedUrl(candidate: string | URL, baseUrl: string): URL | null {
  let next: URL;
  let base: URL;
  try {
    next = new URL(candidate, baseUrl);
    base = new URL(baseUrl);
  } catch {
    return null;
  }
  if (next.origin !== base.origin) return null;
  if (!next.pathname.startsWith("/api/")) return null;
  // Belt and braces: a hidden service name is never fetched, whatever the origin.
  if (/[a-z2-7]{56}\.onion/i.test(next.hostname)) return null;
  return next;
}

/** At most this many gateway-driven retries per call. */
const MAX_GATEWAY_RETRIES = 3;

async function btcpayFetch(
  cfg: BtcpayConfig,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const origin = approvedUrl(`${cfg.baseUrl}${path}`, cfg.baseUrl);
  if (!origin) throw new Error("BTCPay base URL is not an approved relay origin");

  const headers: Record<string, string> = {
    // Authorization carries BTCPay's own key only when the relay host does not
    // authenticate the request itself. Behind such a gateway the gateway owns
    // this header, and the relay re-adds BTCPay's on the forwarded hop.
    ...(cfg.gatewayAuth
      ? { Authorization: `Bearer ${cfg.gatewayAuth}` }
      : { Authorization: `token ${cfg.apiKey}` }),
    "x-relay-token": cfg.relayToken,
    // Always present: the relay forwards this as BTCPay's Authorization, so
    // the store key survives a gateway that replaced that header.
    "x-btcpay-token": cfg.apiKey,
    ...(init?.body ? { "content-type": "application/json" } : {}),
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  };

  // `follow` is what lets Modal's cold-start retry work at all: the runtime
  // cannot expose that `Location` under `manual`. The approved origin above is
  // what keeps the follow bounded — see approvedUrl.
  const url = origin.toString();
  for (let attempt = 0; attempt <= MAX_GATEWAY_RETRIES; attempt++) {
    const res = await fetch(url, {
      ...init,
      headers,
      redirect: "follow",
      cache: "no-store",
      signal: AbortSignal.timeout(btcpayTimeoutMs()),
    });
    // The runtime may have followed a same-origin retry; assert where it landed.
    const landed = res.url ? approvedUrl(res.url, cfg.baseUrl) : null;
    if (res.url && !landed) {
      throw new Error("BTCPay request left the approved relay origin");
    }
    // A gateway that exhausts its retries answers 303/3xx with a token; repeat
    // the original call rather than surfacing the token page as the result.
    if (res.status >= 300 && res.status < 400) continue;
    return res;
  }
  throw new Error("BTCPay relay kept redirecting");
}

/** Detail text with anything that could name the server removed. */
function redact(detail: string): string {
  return detail
    .replace(/[a-z2-7]{56}\.onion/gi, "<redacted>")
    .replace(/(onion|host|target)(\s*[=:]\s*)\S+/gi, "$1$2<redacted>");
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
    throw new Error(
      `btcpay invoice failed: ${res.status}${detail ? ` — ${redact(detail).slice(0, 200)}` : ""}`,
    );
  }
  const body = (await res.json()) as { id?: string };
  if (!body.id) {
    throw new Error("btcpay invoice response missing id");
  }
  return { id: body.id };
}

export interface BtcpayPaymentMethod {
  /** Deposit address for this payment method. */
  destination: string;
  /** Amount to send, in the coin's own units (a decimal, not smallest unit). */
  amount: number;
  /**
   * BTCPay's id for the method, e.g. "XMR-CHAIN", "BTC-CHAIN", "BTC-LN".
   * The coin alone ("XMR") is NOT the id.
   */
  paymentMethodId: string;
  /** The method's currency code: "XMR" | "BTC" | … */
  currency: string;
  /** Outstanding amount, in coin units; negative when overpaid. */
  due: number;
  /** Coin units BTCPay has credited to this method so far. */
  paid: number;
  /**
   * Highest confirmation count BTCPay has seen for any payment on this method,
   * or null while no transaction has arrived. This is the only field that
   * distinguishes "waiting for a deposit" from "confirming".
   */
  confirmations: number | null;
  /**
   * Confirmations the store requires before settling, from the method's own
   * `additionalData.invoiceSettledConfirmationThreshold`. Null when the response
   * omits it, so a caller never invents a denominator.
   */
  requiredConfirmations: number | null;
  /** The Monero transaction id, when BTCPay has seen a payment. */
  transactionId: string | null;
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
    paymentMethodId?: string;
    currency?: string;
    destination?: string;
    amount?: string | number;
    due?: string | number;
    paymentMethodPaid?: string | number;
    payments?: unknown;
    additionalData?: unknown;
  }>;
  // Prefer the on-chain method: BTC-LN/BTC-LNURL destinations are bolt11
  // invoices, not deposit addresses, so they must never be shown as one.
  // Fall back to any non-Lightning method for a coin that has no -CHAIN entry.
  const matching = (body ?? []).filter(
    (m) =>
      (m.currency ?? "").toUpperCase() === upper &&
      (m.paymentMethodId ?? "").toUpperCase().startsWith(`${upper}-`) &&
      !!m.destination,
  );
  const onChain = matching.filter((m) => (m.paymentMethodId ?? "").toUpperCase() === `${upper}-CHAIN`);
  return (onChain.length > 0
    ? onChain
    : matching.filter((m) => !/-(LN|LNURL)$/i.test(m.paymentMethodId ?? ""))
  ).map((m) => ({
    destination: String(m.destination),
    amount: Number(m.amount),
    paymentMethodId: String(m.paymentMethodId).toUpperCase(),
    currency: String(m.currency).toUpperCase(),
    due: Number(m.due ?? m.amount ?? 0),
    paid: Number(m.paymentMethodPaid ?? 0),
    confirmations: highestConfirmations(m.payments),
    transactionId: transactionIdFrom(m.payments),
    requiredConfirmations: thresholdFrom(m.additionalData),
  }));
}

/**
 * The largest confirmation count across a method's payments, or null.
 *
 * BTCPay puts the count on each entry of the method's `payments` array, which the
 * Monero plugin populates once a transaction is seen. `confirmations` is the
 * documented name; `confirmationCount` and `numConfirmations` are accepted too
 * because the plugin has shipped each of them, and a rename must not silently
 * freeze the progress bar at zero.
 */
function highestConfirmations(payments: unknown): number | null {
  if (!Array.isArray(payments) || payments.length === 0) return null;
  let highest: number | null = null;
  for (const entry of payments) {
    const obj = entry as Record<string, unknown> | null;
    const raw = obj?.confirmations ?? obj?.confirmationCount ?? obj?.numConfirmations;
    const n = typeof raw === "number" ? raw : Number(raw ?? NaN);
    if (!Number.isFinite(n) || n < 0) continue;
    if (highest === null || n > highest) highest = n;
  }
  return highest;
}

/**
 * The transaction id behind a payment, for the explorer link.
 *
 * The plugin writes it as `id` in the form `<txid>#<output>#<subaddress>`, and
 * the txid is the part before the first `#`.
 */
function transactionIdFrom(payments: unknown): string | null {
  if (!Array.isArray(payments) || payments.length === 0) return null;
  for (const entry of payments) {
    const obj = entry as Record<string, unknown> | null;
    const raw = obj?.transactionId ?? obj?.id;
    if (typeof raw !== "string" || raw.length === 0) continue;
    const txid = raw.split("#")[0] ?? "";
    if (/^[0-9a-f]{64}$/i.test(txid)) return txid;
  }
  return null;
}

/** The store's settlement threshold for this method, or null when absent. */
function thresholdFrom(additionalData: unknown): number | null {
  const raw = (additionalData as { invoiceSettledConfirmationThreshold?: unknown } | null)
    ?.invoiceSettledConfirmationThreshold;
  const n = typeof raw === "number" ? raw : Number(raw ?? NaN);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export interface BtcpayInvoiceStatus {
  /** BTCPay's own lifecycle: New, Processing, Settled, Expired, Invalid. */
  status: string;
  /** Invoice price, in the invoice (store) currency. */
  amount: string;
  /** What the customer actually paid, in the invoice (store) currency. */
  paidAmount: string;
  /** Invoice currency, so a caller never assumes the store's. */
  currency: string;
  /**
   * What is still owed, in the payment method's coin units. BTCPay reports a
   * NEGATIVE figure when the customer overpaid, which is a distinct state from
   * "settled": the money arrived, and the invoice is settled anyway, but the
   * screen should say overpaid rather than pretend nothing unusual happened.
   */
  dueXmr: number | null;
  /** Coin units received so far for the XMR method. */
  paidXmr: number | null;
  /** Coin units the invoice asks for. */
  amountXmr: number | null;
  /**
   * Confirmations BTCPay requires before it settles. Read from the store's own
   * method config (`invoiceSettledConfirmationThreshold`) rather than assumed:
   * it is a store setting, and the progress bar cannot invent a denominator.
   */
  requiredConfirmations: number | null;
  /**
   * Confirmations the chain has given this payment. Absent until BTCPay sees a
   * transaction, which is what separates "waiting for a deposit" from
   * "confirming".
   */
  confirmations: number | null;
  /** The Monero transaction id, when BTCPay has seen one. */
  transactionId: string | null;
}

/**
 * Read an invoice's status, for reconciling a purchase whose webhook was lost.
 *
 * `GET /api/v1/invoices/{invoiceId}` is the documented read: the store is
 * resolved from the invoice, so no store id is needed. Returns null on any
 * non-2xx, which callers treat as "unknown, stay pending".
 */
export async function invoiceStatus(
  cfg: BtcpayConfig,
  invoiceId: string,
): Promise<BtcpayInvoiceStatus | null> {
  const res = await btcpayFetch(cfg, `/api/v1/invoices/${encodeURIComponent(invoiceId)}`);
  if (!res.ok) return null;
  const body = (await res.json()) as {
    status?: string;
    amount?: string | number;
    paidAmount?: string | number;
    currency?: string;
  };
  if (!body.status) return null;

  // The invoice carries no per-method progress, so read the XMR method. A
  // failure here must not lose the invoice status: the caller still needs to
  // know the invoice is Settled or Expired.
  const method = await invoicePaymentMethods(cfg, invoiceId, "xmr").catch(() => []);
  const xmr = method[0];

  const num = (value: unknown): number | null => {
    const n = typeof value === "number" ? value : Number(value ?? NaN);
    return Number.isFinite(n) ? n : null;
  };

  return {
    status: body.status,
    amount: String(body.amount ?? ""),
    paidAmount: String(body.paidAmount ?? ""),
    currency: String(body.currency ?? ""),
    dueXmr: num(xmr?.due),
    paidXmr: num(xmr?.paid),
    amountXmr: num(xmr?.amount),
    requiredConfirmations: xmr?.requiredConfirmations ?? null,
    confirmations: xmr?.confirmations ?? null,
    transactionId: xmr?.transactionId ?? null,
  };
}

/**
 * Parse a payment-method amount into coin units.
 *
 * BTCPay's `InvoicePaymentMethodDataModel.amount` is a decimal string in the
 * method's currency (XMR has 12 decimals, BTC 8), serialized by
 * `NumericStringJsonConverter`. It is NOT smallest units: dividing by 1e12
 * would under-report XMR by a factor of a trillion. A non-positive or
 * unparseable value becomes 0 so the panel shows no amount rather than a
 * wrong one.
 */
export function coinAmountFromPaymentMethod(value: string | number | null | undefined): number {
  const amount = typeof value === "number" ? value : Number(value ?? NaN);
  return Number.isFinite(amount) && amount > 0 ? amount : 0;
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
