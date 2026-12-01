import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createSign, generateKeyPairSync } from "node:crypto";
import path from "node:path";
import fs from "node:fs";

/**
 * The CryptAPI webhook must email ops exactly once, and only for a purchase it
 * actually credited. The mailer is stubbed so the test observes the call the
 * route makes, not the mailer's own body (tests/mailer.test.ts owns that).
 */
const { sendPaymentEmail } = vi.hoisted(() => ({ sendPaymentEmail: vi.fn() }));
vi.mock("@/lib/mailer", () => ({ sendPaymentEmail }));

const TMP = path.join(process.cwd(), "data", "test-webhook-email.db");
const SECRET = "gwsecret";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PUBKEY_PEM = publicKey.export({ type: "spki", format: "pem" }).toString();

async function fresh() {
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  process.env.APP_DB_PATH = TMP;
  process.env.BASE_URL = "https://app.test";
  process.env.GATEWAY_WEBHOOK_SECRET = SECRET;
  process.env.CRYPTAPI_PUBKEY = PUBKEY_PEM;
  const users = await import("@/lib/users");
  const purchases = await import("@/lib/purchases");
  const credits = await import("@/lib/credits");
  return { users, purchases, credits };
}

/** A GET callback signed over the exact URL, as CryptAPI sends it. */
function signedCallback(url: string): Request {
  const signer = createSign("RSA-SHA256");
  signer.update(url);
  const sig = signer.sign(privateKey, "base64");
  return new Request(url, { method: "GET", headers: { "x-ca-signature": sig } });
}

beforeEach(() => {
  sendPaymentEmail.mockReset();
  vi.resetModules();
});

afterEach(() => {
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  for (const k of ["APP_DB_PATH", "BASE_URL", "GATEWAY_WEBHOOK_SECRET", "CRYPTAPI_PUBKEY"]) {
    delete process.env[k];
  }
  vi.unstubAllGlobals();
});

describe("CryptAPI confirmed webhook", () => {
  it("emails ops once with the credited purchase's terms", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("wh1@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 12, "btc", "nonce-1");
    await m.purchases.attachCharge(p.id, "bc1qaddr");

    const url =
      `https://app.test/api/webhooks/gateway/${SECRET}?invoice=${p.id}` +
      `&nonce=nonce-1&pending=0&uuid=uuid-1` +
      `&value_coin_convert=${encodeURIComponent(JSON.stringify({ USD: (p.amount_usd_cents / 100).toFixed(2) }))}`;
    const { GET } = await import("@/app/api/webhooks/gateway/[secret]/route");

    const res = await GET(signedCallback(url), { params: Promise.resolve({ secret: SECRET }) });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("*ok*");
    expect(await m.credits.balanceSeconds(uid)).toBe(43200);
    expect(sendPaymentEmail).toHaveBeenCalledTimes(1);
    expect(sendPaymentEmail).toHaveBeenCalledWith({
      purchaseId: p.id,
      coin: "btc",
      seconds: 43200,
      amountUsdCents: p.amount_usd_cents,
    });
  });

  it("emails nothing when a redelivery credits nothing", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("wh2@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 12, "btc", "nonce-2");
    await m.purchases.attachCharge(p.id, "bc1qaddr");

    const url =
      `https://app.test/api/webhooks/gateway/${SECRET}?invoice=${p.id}` +
      `&nonce=nonce-2&pending=0&uuid=uuid-2`;
    const { GET } = await import("@/app/api/webhooks/gateway/[secret]/route");
    const ctx = { params: Promise.resolve({ secret: SECRET }) };

    await GET(signedCallback(url), ctx);
    await GET(signedCallback(url), ctx);

    expect(sendPaymentEmail).toHaveBeenCalledTimes(1); // first delivery only
    expect(await m.credits.balanceSeconds(uid)).toBe(43200);
  });

  it("emails nothing for a pending callback or a forged signature", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("wh3@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 12, "btc", "nonce-3");
    await m.purchases.attachCharge(p.id, "bc1qaddr");

    const { GET } = await import("@/app/api/webhooks/gateway/[secret]/route");
    const ctx = { params: Promise.resolve({ secret: SECRET }) };

    const pendingUrl =
      `https://app.test/api/webhooks/gateway/${SECRET}?invoice=${p.id}` +
      `&nonce=nonce-3&pending=1&uuid=uuid-3`;
    await GET(signedCallback(pendingUrl), ctx);

    const forged = new Request(pendingUrl.replace("pending=1", "pending=0"), {
      method: "GET",
      headers: { "x-ca-signature": "AAAA" },
    });
    const forgedRes = await GET(forged, ctx);

    // Signature verification runs before the purchase lookup, so a forged
    // request never reaches the credit path.
    expect(forgedRes.status).toBe(401);
    expect(sendPaymentEmail).not.toHaveBeenCalled();
    expect(await m.credits.balanceSeconds(uid)).toBe(0);
  });
});
