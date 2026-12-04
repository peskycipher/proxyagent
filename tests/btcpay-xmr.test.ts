import { createHmac } from "node:crypto";
import { describe, it, expect, afterEach, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";

const TMP = path.join(process.cwd(), "data", "test-btcpay-xmr.db");

async function fresh() {
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  process.env.APP_DB_PATH = TMP;
  process.env.BTCPAY_URL = "https://pay.example.test";
  process.env.BTCPAY_STORE_ID = "store-1";
  process.env.BTCPAY_RELAY_TOKEN = "relay-secret";
  process.env.BTCPAY_API_KEY = "key-1"; // gitleaks:allow
  process.env.BTCPAY_WEBHOOK_SECRET = "whsec"; // gitleaks:allow
  const db = await import("@/lib/db");
  const users = await import("@/lib/users");
  const purchases = await import("@/lib/purchases");
  const credits = await import("@/lib/credits");
  return { db, users, purchases, credits };
}

afterEach(() => {
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  for (const k of ["APP_DB_PATH", "BTCPAY_URL", "BTCPAY_STORE_ID", "BTCPAY_API_KEY", "BTCPAY_RELAY_TOKEN", "BTCPAY_WEBHOOK_SECRET"]) {
    delete process.env[k];
  }
  vi.unstubAllGlobals();
});

/** The exact route shape the webhook posts: HMAC over the raw body. */
function signed(body: string): Request {
  const sig = createHmac("sha256", "whsec").update(body).digest("hex");
  return new Request("https://app.test/api/webhooks/btcpay", {
    method: "POST",
    headers: { "btcpay-sig": `sha256=${sig}`, "content-type": "application/json" },
    body,
  });
}

describe("XMR settlement through BTCPay", () => {
  it("stores the invoice id at charge creation so reconciliation can find it", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("x1@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 12, "xmr", "nonce-1");
    await m.purchases.attachCharge(p.id, "4AdUndDestination", "inv-42");

    const stored = await m.purchases.getPurchase(p.id);
    expect(stored?.address_in).toBe("4AdUndDestination");
    expect(stored?.gateway_ref).toBe("inv-42");
  });

  it("credits once when the invoice settles, and ignores a redelivery", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("x2@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 12, "xmr", "nonce-2");
    await m.purchases.attachCharge(p.id, "4AdUndDestination", "inv-42");

    const { POST } = await import("@/app/api/webhooks/btcpay/route");
    const body = JSON.stringify({
      type: "InvoiceSettled",
      invoiceId: "inv-42",
      metadata: { orderId: p.id },
      amount: "73.56",
    });

    const first = await POST(signed(body));
    expect(first.status).toBe(200);
    expect(await m.credits.balanceSeconds(uid)).toBe(43200);
    expect((await m.purchases.getPurchase(p.id))?.status).toBe("confirmed");

    const second = await POST(signed(body));
    expect(second.status).toBe(200);
    expect(await m.credits.balanceSeconds(uid)).toBe(43200); // exactly once
  });

  it("rejects a webhook whose signature does not match", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("x3@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 12, "xmr");
    const body = JSON.stringify({ type: "InvoiceSettled", metadata: { orderId: p.id }, amount: "73.56" });

    const tampered = new Request("https://app.test/api/webhooks/btcpay", {
      method: "POST",
      headers: { "btcpay-sig": "sha256=00", "content-type": "application/json" },
      body,
    });
    const { POST } = await import("@/app/api/webhooks/btcpay/route");
    expect((await POST(tampered)).status).toBe(401);
    expect(await m.credits.balanceSeconds(uid)).toBe(0);
  });

  it("does not credit on InvoiceProcessing, which can regress to Invalid", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("x4@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 12, "xmr", "nonce-4");
    await m.purchases.attachCharge(p.id, "4AdUndDestination", "inv-44");

    const { POST } = await import("@/app/api/webhooks/btcpay/route");
    const body = JSON.stringify({
      type: "InvoiceProcessing",
      invoiceId: "inv-44",
      metadata: { orderId: p.id },
    });
    const res = await POST(signed(body));
    expect(res.status).toBe(200);
    expect(await m.credits.balanceSeconds(uid)).toBe(0);
    expect((await m.purchases.getPurchase(p.id))?.status).toBe("pending");
  });

  it("keeps the stored invoice id in gateway_ref after crediting", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("x5@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 12, "xmr", "nonce-5");
    await m.purchases.attachCharge(p.id, "4AdUndDestination", "inv-55");

    const { POST } = await import("@/app/api/webhooks/btcpay/route");
    const body = JSON.stringify({ type: "InvoiceSettled", invoiceId: "inv-55", metadata: { orderId: p.id } });
    expect((await POST(signed(body))).status).toBe(200);

    // Reconciliation polls /stores/{id}/invoices/{invoiceId} with this value.
    expect((await m.purchases.getPurchase(p.id))?.gateway_ref).toBe("inv-55");
  });
});

describe("purchasable coin list", () => {
  it("offers XMR only when the BTCPay rail is configured", async () => {
    await fresh();
    const { purchasableCoins } = await import("@/lib/gateway");
    expect(purchasableCoins()).toContain("xmr");

    delete process.env.BTCPAY_API_KEY;
    vi.resetModules();
    const reloaded = await import("@/lib/gateway");
    expect(reloaded.purchasableCoins()).not.toContain("xmr");
  });
});
