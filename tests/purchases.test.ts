import { describe, it, expect, afterEach } from "vitest";
import { generateKeyPairSync, createSign } from "node:crypto";
import { priceUsdCents } from "@/lib/pricing";
import path from "node:path";
import fs from "node:fs";

const TMP = path.join(process.cwd(), "data", "test-purchases.db");

async function fresh() {
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  process.env.APP_DB_PATH = TMP;
  const users = await import("@/lib/users");
  const purchases = await import("@/lib/purchases");
  const credits = await import("@/lib/credits");
  return { users, purchases, credits, getPurchase: purchases.getPurchase, createPurchase: purchases.createPurchase, confirmPurchase: purchases.confirmPurchase, balanceSeconds: credits.balanceSeconds, txnsFor: credits.txnsFor, createUser: users.createUser };
}

afterEach(() => {
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  delete process.env.APP_DB_PATH;
});

describe("gateway webhook signature", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const url = "https://site.example/api/webhooks/gateway/secret?uuid=abc&pending=0&invoice=pur_1";

  it("accepts a valid RSA-SHA256 signature over the full URL", async () => {
    const { verifyWebhookSignature } = await import("@/lib/gateway");
    const signer = createSign("RSA-SHA256");
    signer.update(url);
    const sig = signer.sign(privateKey, "base64");
    expect(verifyWebhookSignature(url, sig, publicKeyPem)).toBe(true);
  });

  it("rejects tampered data and missing signatures", async () => {
    const { verifyWebhookSignature } = await import("@/lib/gateway");
    const signer = createSign("RSA-SHA256");
    signer.update(url);
    const sig = signer.sign(privateKey, "base64");
    expect(verifyWebhookSignature(url + "&x=1", sig, publicKeyPem)).toBe(false);
    expect(verifyWebhookSignature(url, null, publicKeyPem)).toBe(false);
  });
});

describe("purchases", () => {
  it("creates a purchase with tier price and seconds", async () => {
    const { createUser, createPurchase } = await fresh();
    const uid = await createUser("u1@example.com", "password123");
    const p = await createPurchase(uid, 24, "btc");
    // The amount itself is pinned in tests/pricing.test.ts; here the purchase
    // must carry whatever the pricing module says a 24h block costs.
    expect(p.amount_usd_cents).toBe(priceUsdCents(24));
    expect(p.seconds).toBe(86400);
    expect(p.status).toBe("pending");
  });

  it("stores the webhook nonce with the purchase", async () => {
    const { createUser, createPurchase, getPurchase } = await fresh();
    const uid = await createUser("u1b@example.com", "password123");
    const p = await createPurchase(uid, 12, "btc", "nonce123");
    const stored = await getPurchase(p.id);
    expect(stored?.nonce).toBe("nonce123");
  });

  it("confirmPurchase is idempotent and credits exactly once", async () => {
    const { createUser, createPurchase, confirmPurchase, balanceSeconds, txnsFor } = await fresh();
    const uid = await createUser("u2@example.com", "password123");
    const p = await createPurchase(uid, 12, "btc");
    const first = await confirmPurchase(p.id, "uuid-1", p.amount_usd_cents);
    expect(first!.credited).toBe(true);
    const second = await confirmPurchase(p.id, "uuid-2", p.amount_usd_cents);
    expect(second!.credited).toBe(false); // already confirmed
    expect(await balanceSeconds(uid)).toBe(43200);
    expect((await txnsFor(uid)).length).toBe(1);
  });

  it("marks underpaid purchases and credits nothing", async () => {
    const { createUser, createPurchase, confirmPurchase, balanceSeconds, getPurchase } = await fresh();
    const uid = await createUser("u3@example.com", "password123");
    const p = await createPurchase(uid, 120, "ltc");
    const res = await confirmPurchase(p.id, "uuid-3", 500); // under 51492-2% tolerance
    expect(res!.credited).toBe(false);
    expect((await getPurchase(p.id))!.status).toBe("underpaid");
    expect(await balanceSeconds(uid)).toBe(0);
  });
});

describe("purchase rows", () => {
  it("stores only the time-block fields", async () => {
    const { createUser, createPurchase, getPurchase } = await fresh();
    const uid = await createUser("up@example.com", "password123");
    const p = await createPurchase(uid, 12, "btc", "nx");
    const stored = await getPurchase(p.id);
    expect(stored?.seconds).toBe(43200);
    expect(stored?.amount_usd_cents).toBe(priceUsdCents(12));
  });
});
