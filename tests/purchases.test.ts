import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { generateKeyPairSync, createSign } from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import { vi } from "vitest";

const TMP = path.join(process.cwd(), "data", "test-purchases.db");

async function fresh() {
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  process.env.APP_DB_PATH = TMP;
  const db = await import("@/lib/db");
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
    expect(p.amount_usd_cents).toBe(14501);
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
    const first = await confirmPurchase(p.id, "uuid-1", 7632);
    expect(first!.credited).toBe(true);
    const second = await confirmPurchase(p.id, "uuid-2", 7632);
    expect(second!.credited).toBe(false); // already confirmed
    expect(await balanceSeconds(uid)).toBe(43200);
    expect((await txnsFor(uid)).length).toBe(1);
  });

  it("marks underpaid purchases and credits nothing", async () => {
    const { createUser, createPurchase, confirmPurchase, balanceSeconds, getPurchase } = await fresh();
    const uid = await createUser("u3@example.com", "password123");
    const p = await createPurchase(uid, 120, "ltc");
    const res = await confirmPurchase(p.id, "uuid-3", 500); // under 16218-2% tolerance
    expect(res!.credited).toBe(false);
    expect((await getPurchase(p.id))!.status).toBe("underpaid");
    expect(await balanceSeconds(uid)).toBe(0);
  });
});

describe("per-GPU purchase pricing (the shared live rate source)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.VAST_API_KEY;
  });

  it("refuses a cluster purchase when the market is unpriced — nothing inserted, nothing charged", async () => {
    // Simulate an unpriced market: the vast search fails and there is no
    // live price — the purchase must be refused BEFORE insert (no catalog
    // estimate may back a per-GPU charge). Shared-pool pricing untouched.
    // VAST_API_KEY is deleted explicitly: this host's own shell env carries
    // one, which must not leak into "unavailable" test conditions.
    vi.resetModules();
    delete process.env.VAST_API_KEY;
    const { createUser, createPurchase } = await fresh();
    const uid = await createUser("up@example.com", "password123");
    await expect(createPurchase(uid, 12, "btc", "nx", "rtx4090x4")).rejects.toThrow(
      /no live GPU price/,
    );
    const rows = await (await (await import("@/lib/db")).getDb()).all("SELECT * FROM purchases");
    expect(rows.length).toBe(0); // refused before any insert
  });

  it("prices a cluster purchase from the selected live offer via the shared source", async () => {
    // Fresh module snapshot: the provision cache (per-isolate, 60s TTL) is
    // module-level, so without resetModules this test would read the
    // previous test's market.
    vi.resetModules();
    process.env.VAST_API_KEY = "k";
    const { createUser, createPurchase, getPurchase } = await fresh();
    // The market's selected offer (reliability desc, price asc, id asc) is
    // offer 30 @ 1.5 dph — the charge is 1.5 × 1.2 = 1.8/h, × 12h = 2160.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("/bundles/")) {
          return new Response(
            JSON.stringify({
              offers: [
                { id: 10, rentable: 1, reliability2: 0.9, dph_total: 1.0 },
                { id: 30, rentable: 1, reliability2: 0.99, dph_total: 1.5 },
              ],
            }),
            { status: 200 },
          );
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );
    const uid = await createUser("ul@example.com", "password123");
    const p = await createPurchase(uid, 12, "btc", "nx", "rtx4090x4");
    expect(p.amount_usd_cents).toBe(2160);
    expect((await getPurchase(p.id))!.amount_usd_cents).toBe(2160);
  });
});
