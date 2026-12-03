import { createHmac } from "node:crypto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  BTCPAY_COINS,
  amountFromSmallestUnit,
  btcpayConfig,
  btcpayTimeoutMs,
  createInvoice,
  isOnionUrl,
  invoicePaymentMethods,
  invoiceStatus,
  verifyBtcpaySignature,
} from "@/lib/btcpay";

const ENV_KEYS = ["BTCPAY_URL", "BTCPAY_STORE_ID", "BTCPAY_API_KEY", "BTCPAY_WEBHOOK_SECRET", "BTCPAY_RELAY_TOKEN"] as const;

function setBtcpayEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  process.env.BTCPAY_URL = "https://pay.example.test";
  process.env.BTCPAY_STORE_ID = "store-1";
  process.env.BTCPAY_API_KEY = "key-1"; // gitleaks:allow
  process.env.BTCPAY_WEBHOOK_SECRET = "whsec"; // gitleaks:allow
  Object.assign(process.env, overrides);
}

afterEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  vi.unstubAllGlobals();
});

describe("BTCPay configuration", () => {
  it("is null until every credential is present", () => {
    delete process.env.BTCPAY_URL;
    delete process.env.BTCPAY_STORE_ID;
    delete process.env.BTCPAY_API_KEY;
    expect(btcpayConfig()).toBeNull();
    process.env.BTCPAY_URL = "https://pay.example.test";
    expect(btcpayConfig()).toBeNull();
    process.env.BTCPAY_STORE_ID = "store-1";
    expect(btcpayConfig()).toBeNull();
    process.env.BTCPAY_API_KEY = "key-1";
    expect(btcpayConfig()).toEqual({ baseUrl: "https://pay.example.test", storeId: "store-1", apiKey: "key-1" });
  });

  it("names XMR as the BTCPay coin", () => {
    expect([...BTCPAY_COINS]).toEqual(["xmr"]);
  });
});

describe("BTCPay transport", () => {
  const ONION = "http://abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrstuvwx.onion";

  it("detects an onion base URL", () => {
    expect(isOnionUrl(ONION)).toBe(true);
    expect(isOnionUrl("https://pay.proxyagent.rent")).toBe(false);
    expect(isOnionUrl("not a url")).toBe(false);
  });

  it("treats an onion base URL as unconfigured so XMR hides", () => {
    // The Worker runtime has no Tor client, so an onion here can never work.
    // Returning null hides XMR rather than throwing into the coin list, which
    // every other coin shares.
    setBtcpayEnv({ BTCPAY_URL: ONION });
    expect(btcpayConfig()).toBeNull();
  });

  it("keeps XMR out of the coin list when BTCPAY_URL is an onion", async () => {
    setBtcpayEnv({ BTCPAY_URL: ONION });
    const { purchasableCoins } = await import("@/lib/gateway");
    expect(purchasableCoins()).not.toContain("xmr");
  });

  it("accepts a Tor-side relay URL", () => {
    setBtcpayEnv({ BTCPAY_URL: "https://btcpay-relay.example/" });
    expect(btcpayConfig()?.baseUrl).toBe("https://btcpay-relay.example");
  });

  it("carries the relay token separately from the store key", () => {
    setBtcpayEnv({ BTCPAY_URL: "https://btcpay-relay.example", BTCPAY_RELAY_TOKEN: "relay-secret" });
    const cfg = btcpayConfig();
    expect(cfg?.relayToken).toBe("relay-secret");
    expect(cfg?.apiKey).toBe("key-1");
  });

  it("sends both credentials: x-relay-token for the relay, Authorization for BTCPay", async () => {
    setBtcpayEnv({ BTCPAY_URL: "https://btcpay-relay.example", BTCPAY_RELAY_TOKEN: "relay-secret" });
    // Declare the argument list so mock.calls carries both fetch parameters.
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify({ id: "inv-1", checkoutLink: "https://x/i/inv-1" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await createInvoice(7356, { purchaseId: "pur_1", redirectUrl: "https://app.test/portal" });

    const headers = (fetchMock.mock.calls[0]?.[1]?.headers ?? {}) as Record<string, string>;
    expect(headers["x-relay-token"]).toBe("relay-secret");
    expect(headers["Authorization"]).toBe("token key-1");
  });

  it("gives a Tor round trip more than the old 15s budget", () => {
    // A cold circuit to the onion measured 10.6s for a bare health GET. The
    // default must sit well above that, and an env override must win.
    delete process.env.BTCPAY_TIMEOUT_MS;
    expect(btcpayTimeoutMs()).toBe(60_000);
    expect(btcpayTimeoutMs()).toBeGreaterThan(15_000);
    process.env.BTCPAY_TIMEOUT_MS = "5000";
    expect(btcpayTimeoutMs()).toBe(5000);
    process.env.BTCPAY_TIMEOUT_MS = "nonsense";
    expect(btcpayTimeoutMs()).toBe(60_000);
    delete process.env.BTCPAY_TIMEOUT_MS;
  });
});

describe("createInvoice", () => {
  beforeEach(() => setBtcpayEnv());

  it("posts the USD amount with the purchase id as orderId", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ id: "inv-1", checkoutLink: "https://pay.example.test/i/inv-1" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const inv = await createInvoice(7356, {
      purchaseId: "pur_1",
      redirectUrl: "https://app.test/portal",
    });

    expect(inv).toEqual({ id: "inv-1", checkoutLink: "https://pay.example.test/i/inv-1" });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://pay.example.test/api/v1/stores/store-1/invoices");
    expect((init.headers as Record<string, string>).Authorization).toBe("token key-1");
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.amount).toBe("73.56");
    expect(body.currency).toBe("USD");
    expect(body.metadata).toEqual({ orderId: "pur_1" });
  });

  it("fails loudly on a non-2xx response instead of returning a fake invoice", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 401 })));
    await expect(
      createInvoice(100, { purchaseId: "pur_2", redirectUrl: "https://app.test/portal" }),
    ).rejects.toThrow(/btcpay invoice failed: 401/);
  });
});

describe("invoicePaymentMethods", () => {
  const cfg = { baseUrl: "https://pay.example.test", storeId: "store-1", apiKey: "k" };

  it("keeps only the requested coin and its destination", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify([
            { paymentMethod: "BTC", destination: "bc1q", amount: "1000", amountUnit: "Satoshi" },
            { paymentMethod: "XMR", destination: "4AdUnd", amount: "1600000000000", amountUnit: "Satoshi" },
          ]),
          { status: 200 },
        ),
      ),
    );
    const methods = await invoicePaymentMethods(cfg, "inv-1", "xmr");
    expect(methods).toHaveLength(1);
    expect(methods[0].destination).toBe("4AdUnd");
  });

  it("returns an empty list when the invoice has no matching method", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([]), { status: 200 })));
    expect(await invoicePaymentMethods(cfg, "inv-1", "xmr")).toEqual([]);
  });
});

describe("amountFromSmallestUnit", () => {
  it("converts piconero to XMR", () => {
    expect(amountFromSmallestUnit(2_500_000_000_000, "xmr")).toBeCloseTo(2.5, 12);
  });

  it("treats non-positive input as zero", () => {
    expect(amountFromSmallestUnit(0, "xmr")).toBe(0);
    expect(amountFromSmallestUnit(-5, "xmr")).toBe(0);
  });
});

describe("invoiceStatus", () => {
  const cfg = { baseUrl: "https://pay.example.test", storeId: "store-1", apiKey: "k" };

  it("reads the lifecycle status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ status: "Settled", amount: "73.56" }), { status: 200 })));
    expect(await invoiceStatus(cfg, "inv-1")).toEqual({ status: "Settled", amount: "73.56" });
  });

  it("returns null when the invoice cannot be read", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
    expect(await invoiceStatus(cfg, "inv-1")).toBeNull();
  });
});

describe("verifyBtcpaySignature", () => {
  const secret = "whsec";
  const body = JSON.stringify({ type: "InvoiceSettled", metadata: { orderId: "pur_1" } });
  const sig = (payload: string) => `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;

  it("accepts the HMAC of the exact raw body", () => {
    expect(verifyBtcpaySignature(body, sig(body), secret)).toBe(true);
  });

  it("rejects a tampered body, a wrong header, and a missing secret", () => {
    expect(verifyBtcpaySignature(body + " ", sig(body), secret)).toBe(false);
    expect(verifyBtcpaySignature(body, "sha256=deadbeef", secret)).toBe(false);
    expect(verifyBtcpaySignature(body, null, secret)).toBe(false);
    expect(verifyBtcpaySignature(body, sig(body), null)).toBe(false);
  });
});
