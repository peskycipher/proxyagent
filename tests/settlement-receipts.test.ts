import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHmac, createSign, generateKeyPairSync } from "node:crypto";
import path from "node:path";
import fs from "node:fs";

/**
 * The settlement claim: every path that credits a purchase produces exactly
 * one receipt — one ops email and one `purchase.credited` event — and an
 * already-final purchase produces none.
 *
 * The three entry points are the two webhook rails and reconciliation. They
 * are driven end to end here, so this suite fails if any route grows its own
 * notification again.
 */
const mailer = vi.hoisted(() => ({ sendPaymentEmail: vi.fn() }));
vi.mock("@/lib/mailer", () => ({ sendPaymentEmail: mailer.sendPaymentEmail }));

const telemetry = vi.hoisted(() => ({ track: vi.fn() }));
vi.mock("@/lib/telemetry", () => ({ track: telemetry.track }));

const TMP = path.join(process.cwd(), "data", "test-settlement-receipts.db");
const GW_SECRET = "gwsecret";
const BTCPAY_SECRET = "whsec";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PUBKEY_PEM = publicKey.export({ type: "spki", format: "pem" }).toString();

async function fresh() {
  vi.resetModules();
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  process.env.APP_DB_PATH = TMP;
  process.env.BASE_URL = "https://app.test";
  process.env.GATEWAY_WEBHOOK_SECRET = GW_SECRET;
  process.env.CRYPTAPI_PUBKEY = PUBKEY_PEM;
  process.env.BTCPAY_URL = "https://pay.example.test";
  process.env.BTCPAY_STORE_ID = "store-1";
  process.env.BTCPAY_RELAY_TOKEN = "relay-secret";
  process.env.BTCPAY_API_KEY = "key-1"; // gitleaks:allow
  process.env.BTCPAY_WEBHOOK_SECRET = BTCPAY_SECRET;
  const users = await import("@/lib/users");
  const purchases = await import("@/lib/purchases");
  const credits = await import("@/lib/credits");
  const db = await import("@/lib/db");
  return { users, purchases, credits, db: await db.getDb() };
}

beforeEach(() => {
  mailer.sendPaymentEmail.mockReset();
  telemetry.track.mockReset();
});

afterEach(() => {
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  for (const k of [
    "APP_DB_PATH", "BASE_URL", "GATEWAY_WEBHOOK_SECRET", "CRYPTAPI_PUBKEY",
    "BTCPAY_URL", "BTCPAY_STORE_ID", "BTCPAY_API_KEY", "BTCPAY_RELAY_TOKEN", "BTCPAY_WEBHOOK_SECRET",
  ]) {
    delete process.env[k];
  }
  vi.unstubAllGlobals();
  vi.resetModules();
});

/** A GET callback signed over the exact URL, as CryptAPI sends it. */
function signedCallback(url: string): Request {
  const signer = createSign("RSA-SHA256");
  signer.update(url);
  const sig = signer.sign(privateKey, "base64");
  return new Request(url, { method: "GET", headers: { "x-ca-signature": sig } });
}

/** A BTCPay event signed the way the pay server signs it. */
function signedBtcpay(body: string): Request {
  const sig = createHmac("sha256", BTCPAY_SECRET).update(body).digest("hex");
  return new Request("https://app.test/api/webhooks/btcpay", {
    method: "POST",
    headers: { "btcpay-sig": `sha256=${sig}`, "content-type": "application/json" },
    body,
  });
}

function creditedEvents(): unknown[][] {
  return telemetry.track.mock.calls.filter(([event]) => event === "purchase.credited");
}

describe("one settlement, one receipt", () => {
  it("a CryptAPI confirmation emails and tracks exactly once", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("s1@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 12, "btc", "nonce-1");
    await m.purchases.attachCharge(p.id, "bc1qaddr");

    const url =
      `https://app.test/api/webhooks/gateway/${GW_SECRET}?invoice=${p.id}` +
      `&nonce=nonce-1&pending=0&uuid=uuid-1` +
      `&value_coin_convert=${encodeURIComponent(JSON.stringify({ USD: "41.82" }))}`;
    const { GET } = await import("@/app/api/webhooks/gateway/[secret]/route");
    const ctx = { params: Promise.resolve({ secret: GW_SECRET }) };

    expect((await GET(signedCallback(url), ctx)).status).toBe(200);
    expect(mailer.sendPaymentEmail).toHaveBeenCalledTimes(1);
    expect(creditedEvents()).toHaveLength(1);
    expect(creditedEvents()[0]![1]).toMatchObject({
      "app.purchase.rail": "cryptapi",
      "app.purchase.seconds": 43200,
      "app.purchase.usd_cents": p.amount_usd_cents,
    });

    // Redelivery: already-final, so no second receipt.
    await GET(signedCallback(url), ctx);
    expect(mailer.sendPaymentEmail).toHaveBeenCalledTimes(1);
    expect(creditedEvents()).toHaveLength(1);
  });

  it("a BTCPay settlement emails with the same field vocabulary as CryptAPI", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("s2@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 12, "xmr", "nonce-2");
    await m.purchases.attachCharge(p.id, "4AdUndDestination", "inv-9");

    const body = JSON.stringify({
      type: "InvoiceSettled",
      invoiceId: "inv-9",
      metadata: { orderId: p.id },
      amount: "73.56",
    });
    const { POST } = await import("@/app/api/webhooks/btcpay/route");

    expect((await POST(signedBtcpay(body))).status).toBe(200);
    expect(mailer.sendPaymentEmail).toHaveBeenCalledTimes(1);
    expect(creditedEvents()).toHaveLength(1);
    // The old BTCPay path emitted app.purchase.secs and no amount.
    expect(creditedEvents()[0]![1]).toMatchObject({
      "app.purchase.rail": "btcpay",
      "app.purchase.seconds": 43200,
      "app.purchase.usd_cents": p.amount_usd_cents,
    });

    await POST(signedBtcpay(body));
    expect(mailer.sendPaymentEmail).toHaveBeenCalledTimes(1);
  });

  it("a reconciliation-settled purchase gets the receipt the webhook would have sent", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("s3@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 12, "btc", "nonce-3");
    await m.purchases.attachCharge(p.id, "bc1qaddr");
    await m.db.run("UPDATE purchases SET created_at = ? WHERE id = ?", Date.now() - 120_000, p.id);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            status: "success",
            callbacks: [
              {
                txid_in: "tx1",
                result: "done",
                value_coin: 0.1,
                logs: [
                  {
                    request_url:
                      `https://app.test/api/webhooks/gateway/${GW_SECRET}?invoice=${p.id}` +
                      '&nonce=nonce-3&uuid=uuid-recon&pending=0' +
                      '&value_coin_convert={"USD":"41.82"}',
                  },
                ],
              },
            ],
          }),
          { status: 200 },
        ),
      ),
    );

    const { reconcilePurchase } = await import("@/lib/reconcile");
    expect(await reconcilePurchase(p.id)).toBe("confirmed");
    expect(mailer.sendPaymentEmail).toHaveBeenCalledTimes(1);
    expect(creditedEvents()).toHaveLength(1);
    expect(creditedEvents()[0]![1]).toMatchObject({ "app.purchase.rail": "cryptapi" });
  });

  it("an underpaid payment gets no receipt on any path", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("s4@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 12, "btc", "nonce-4");
    await m.purchases.attachCharge(p.id, "bc1qaddr");

    const url =
      `https://app.test/api/webhooks/gateway/${GW_SECRET}?invoice=${p.id}` +
      `&nonce=nonce-4&pending=0&uuid=uuid-4` +
      `&value_coin_convert=${encodeURIComponent(JSON.stringify({ USD: "5.00" }))}`;
    const { GET } = await import("@/app/api/webhooks/gateway/[secret]/route");
    await GET(signedCallback(url), { params: Promise.resolve({ secret: GW_SECRET }) });

    expect((await m.purchases.getPurchase(p.id))?.status).toBe("underpaid");
    expect(mailer.sendPaymentEmail).not.toHaveBeenCalled();
    expect(creditedEvents()).toHaveLength(0);
    expect(await m.credits.balanceSeconds(uid)).toBe(0);
  });
});
