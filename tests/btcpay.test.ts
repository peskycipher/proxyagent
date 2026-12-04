import { createHmac } from "node:crypto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  BTCPAY_COINS,
  btcpayConfig,
  btcpayTimeoutMs,
  coinAmountFromPaymentMethod,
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
  // A relay endpoint always carries its own credential; config refuses one
  // without it, so the default fixture states a complete relay config.
  process.env.BTCPAY_RELAY_TOKEN = "relay-secret"; // gitleaks:allow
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
    // A relay endpoint needs its own credential: an unauthenticated relay is not
    // the configured transport, so XMR stays hidden until both are present.
    expect(btcpayConfig()).toBeNull();
    process.env.BTCPAY_RELAY_TOKEN = "relay-secret";
    expect(btcpayConfig()).toEqual({
      baseUrl: "https://pay.example.test",
      storeId: "store-1",
      apiKey: "key-1",
      relayToken: "relay-secret",
    });
  });

  it("separates unset from misconfigured, and says why only when misconfigured", async () => {
    // `purchasableCoins()` calls btcpayConfig() on every portal and chat
    // render, so it must be pure and silent. The reason lives in a separate
    // accessor the startup path logs once.
    const { btcpayConfigProblem } = await import("@/lib/btcpay");

    // Unset is a normal state: XMR is simply not offered, and nothing reports.
    expect(btcpayConfig()).toBeNull();
    expect(btcpayConfigProblem({})).toBeNull();

    // A relay URL with no credential is a misconfiguration with a named cause.
    expect(
      btcpayConfigProblem({
        BTCPAY_URL: "https://relay.example",
        BTCPAY_STORE_ID: "store-1",
        BTCPAY_API_KEY: "key-1",
      })?.message,
    ).toBe("BTCPAY_RELAY_TOKEN is required when BTCPAY_URL is a relay");

    // Each refused shape names its own reason, so an operator is not guessing.
    expect(
      btcpayConfigProblem({
        BTCPAY_URL: "http://relay.example",
        BTCPAY_STORE_ID: "store-1",
        BTCPAY_API_KEY: "key-1",
        BTCPAY_RELAY_TOKEN: "t",
      })?.message,
    ).toBe("BTCPAY_URL must be the relay's https endpoint");
    expect(
      btcpayConfigProblem({
        BTCPAY_URL: "https://relay.example",
        BTCPAY_STORE_ID: "store-1",
      })?.message,
    ).toBe("BTCPay is partially configured; XMR stays hidden");

    // Configured and valid: no problem to report.
    expect(
      btcpayConfigProblem({
        BTCPAY_URL: "https://relay.example",
        BTCPAY_STORE_ID: "store-1",
        BTCPAY_API_KEY: "key-1",
        BTCPAY_RELAY_TOKEN: "t",
      }),
    ).toBeNull();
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

  it("refuses an http base URL: there is no direct transport", () => {
    // http can only be a direct hop to some server, which is the shape this
    // rail must never take. Hiding XMR is the fail-closed outcome.
    setBtcpayEnv({ BTCPAY_URL: "http://pay.example.test", BTCPAY_RELAY_TOKEN: "relay-secret" });
    expect(btcpayConfig()).toBeNull();
  });

  it("redacts anything naming the server from an error detail", async () => {
    setBtcpayEnv({ BTCPAY_RELAY_TOKEN: "relay-secret" });
    const onion = `${"b".repeat(56)}.onion`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(`upstream connect failed: ${onion} unreachable`, { status: 502 })),
    );
    const err = await createInvoice(100, {
      purchaseId: "pur_3",
      redirectUrl: "https://app.test/portal",
    }).catch((e: Error) => e);
    // The message keeps the diagnosis and drops the identity: this string is
    // what logger.error ships, and the alert sink forwards fields off-box.
    expect((err as Error).message).toContain("btcpay invoice failed: 502");
    expect((err as Error).message).toContain("<redacted>");
    expect((err as Error).message).not.toContain(onion);
    expect((err as Error).message).not.toContain("b".repeat(56));
  });

  it("sends both credentials: x-relay-token for the relay, Authorization for BTCPay", async () => {
    setBtcpayEnv({ BTCPAY_URL: "https://btcpay-relay.example", BTCPAY_RELAY_TOKEN: "relay-secret" });
    // Declare the argument list so mock.calls carries both fetch parameters.
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
      new Response(JSON.stringify({ id: "inv-1", checkoutLink: `https://x/i/${url}`, ok: !!init }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await createInvoice(7356, { purchaseId: "pur_1", redirectUrl: "https://app.test/portal" });

    const headers = (fetchMock.mock.calls[0]?.[1]?.headers ?? {}) as Record<string, string>;
    expect(headers["x-relay-token"]).toBe("relay-secret");
    expect(headers["Authorization"]).toBe("token key-1");
  });

  it("never caches a relay response and only targets the approved origin", async () => {
    setBtcpayEnv({ BTCPAY_RELAY_TOKEN: "relay-secret" });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
      new Response(JSON.stringify({ id: "inv-1", seen: !!url && !!init }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await createInvoice(100, { purchaseId: "pur_1", redirectUrl: "https://app.test/portal" });
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.cache).toBe("no-store");
    // Pinned to the configured relay origin, so any redirect the runtime follows
    // can only land somewhere already approved.
    expect(new URL(String(fetchMock.mock.calls[0]?.[0])).origin).toBe("https://pay.example.test");
  });

  it("survives a gateway retry page by repeating the call", async () => {
    // Modal answers 303 while a container is cold. The rail repeats the call
    // instead of returning that page as if it were BTCPay's answer.
    setBtcpayEnv({ BTCPAY_RELAY_TOKEN: "relay-secret" });
    const calls: string[] = [];
    const fetchMock = vi.fn(
      async (url: string, init?: RequestInit): Promise<Response> => {
        calls.push(init ? url : url);
        if (calls.length === 1) return new Response(null, { status: 303 });
        return new Response(JSON.stringify({ id: "inv-1" }), { status: 200 });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    const inv = await createInvoice(100, { purchaseId: "p", redirectUrl: "https://app.test/portal" });
    expect(inv).toEqual({ id: "inv-1" });
    expect(calls).toHaveLength(2);
    // The retry carries the same credentials; the hop never drops them.
    const retried = fetchMock.mock.calls[1]?.[1] as RequestInit;
    const h = retried.headers as Record<string, string>;
    expect(h["x-relay-token"]).toBe("relay-secret");
    expect(h["x-btcpay-token"]).toBe("key-1");
  });

  it("refuses to fetch a hidden service even when the base URL names one", async () => {
    // A followed Location is bounded by never targeting anything but the
    // approved relay origin; an onion base URL is rejected before any socket.
    const onion = `${"e".repeat(56)}.onion`;
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      createInvoice(100, {
        purchaseId: "p",
        redirectUrl: "https://app.test/portal",
        cfg: { baseUrl: `http://${onion}`, storeId: "s", apiKey: "k", relayToken: "t" },
      }),
    ).rejects.toThrow(/approved relay origin/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("waits longer than the relay, so the relay's reason survives", () => {
    // A cold Tor circuit to a hidden service outlives any short budget. The
    // app must not abort first: a caller who sees "gateway error" instead of
    // the relay's reason loses the diagnosis. The relay allows 180 s per
    // socket operation, so the app's default must exceed that.
    const RELAY_SOCKET_TIMEOUT_MS = 180_000;
    delete process.env.BTCPAY_TIMEOUT_MS;
    expect(btcpayTimeoutMs()).toBeGreaterThan(RELAY_SOCKET_TIMEOUT_MS);
    // An explicit override still wins, including a deliberately short one.
    process.env.BTCPAY_TIMEOUT_MS = "5000";
    expect(btcpayTimeoutMs()).toBe(5000);
    process.env.BTCPAY_TIMEOUT_MS = "nonsense";
    expect(btcpayTimeoutMs()).toBeGreaterThan(RELAY_SOCKET_TIMEOUT_MS);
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

    // checkoutLink is deliberately not in the contract: BTCPay builds it from
    // its own external URL, which on this deployment can be the onion.
    expect(inv).toEqual({ id: "inv-1" });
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
  const cfg = { baseUrl: "https://pay.example.test", storeId: "store-1", apiKey: "k", relayToken: "relay-secret" };

  it("matches the method by currency and id prefix, not the bare coin", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify([
            { paymentMethodId: "BTC-CHAIN", currency: "BTC", destination: "bc1q", amount: "0.0001", due: "0.0001" },
            { paymentMethodId: "XMR-CHAIN", currency: "XMR", destination: "4AdUnd", amount: "8.0", due: "8.0" },
          ]),
          { status: 200 },
        ),
      ),
    );
    const methods = await invoicePaymentMethods(cfg, "inv-1", "xmr");
    expect(methods).toHaveLength(1);
    expect(methods[0]).toMatchObject({
      destination: "4AdUnd",
      paymentMethodId: "XMR-CHAIN",
      currency: "XMR",
      amount: 8,
    });
  });

  it("does not confuse BTC-LN with BTC, or a bare coin id with a method id", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify([
            // Old shape: no currency, bare coin as the id. Must not match.
            { paymentMethod: "XMR", destination: "old", amount: "1" },
            { paymentMethodId: "BTC-LN", currency: "BTC", destination: "lnbc", amount: "0.001" },
          ]),
          { status: 200 },
        ),
      ),
    );
    expect(await invoicePaymentMethods(cfg, "inv-1", "xmr")).toEqual([]);
    expect(await invoicePaymentMethods(cfg, "inv-1", "btc")).toEqual([]);
  });

  it("returns an empty list when the invoice has no matching method", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([]), { status: 200 })));
    expect(await invoicePaymentMethods(cfg, "inv-1", "xmr")).toEqual([]);
  });

  it("fails loudly on a non-2xx response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 403 })));
    await expect(invoicePaymentMethods(cfg, "inv-1", "xmr")).rejects.toThrow(/403/);
  });
});

describe("coinAmountFromPaymentMethod", () => {
  it("treats BTCPay's decimal string as coin units, not smallest units", () => {
    // 8 XMR arrives as "8.0". Dividing by 1e12 would give 8e-12.
    expect(coinAmountFromPaymentMethod("8.0")).toBe(8);
    expect(coinAmountFromPaymentMethod("0.0001")).toBe(0.0001);
    expect(coinAmountFromPaymentMethod(2.5)).toBe(2.5);
  });

  it("returns 0 for unusable values so the panel shows no amount", () => {
    expect(coinAmountFromPaymentMethod("0")).toBe(0);
    expect(coinAmountFromPaymentMethod("-1")).toBe(0);
    expect(coinAmountFromPaymentMethod("")).toBe(0);
    expect(coinAmountFromPaymentMethod(null)).toBe(0);
    expect(coinAmountFromPaymentMethod(undefined)).toBe(0);
    expect(coinAmountFromPaymentMethod("nonsense")).toBe(0);
  });
});

describe("invoiceStatus", () => {
  const cfg = { baseUrl: "https://pay.example.test", storeId: "store-1", apiKey: "k", relayToken: "relay-secret" };

  it("reads the documented invoice path without a store id", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/invoices/inv-1")) {
        return new Response(
          JSON.stringify({ status: "Settled", amount: "73.56", paidAmount: "73.60", currency: "USD" }),
          { status: 200 },
        );
      }
      // The XMR method read that supplies the lifecycle detail (confirmations,
      // threshold, amount). It is a second call by design: the invoice alone
      // carries no per-method progress.
      return new Response(
        JSON.stringify([
          {
            paymentMethodId: "XMR-CHAIN",
            currency: "XMR",
            destination: "8ABC",
            amount: "0.21",
            due: "-0.01",
            paymentMethodPaid: "0.22",
            payments: [{ id: "0c3bc7336b19a3c5249afb78bf06f3f1e3f4f8f65dff4429b79350ded675c2bb#0#11", confirmations: 10 }],
            additionalData: { invoiceSettledConfirmationThreshold: 10 },
          },
        ]),
        { status: 200 },
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(await invoiceStatus(cfg, "inv-1")).toEqual({
      status: "Settled",
      amount: "73.56",
      paidAmount: "73.60",
      currency: "USD",
      // The lifecycle detail the progress stepper needs, parsed at this boundary.
      dueXmr: -0.01,
      paidXmr: 0.22,
      amountXmr: 0.21,
      requiredConfirmations: 10,
      confirmations: 10,
      transactionId: "0c3bc7336b19a3c5249afb78bf06f3f1e3f4f8f65dff4429b79350ded675c2bb",
    });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://pay.example.test/api/v1/invoices/inv-1");
  });

  it("reports paidAmount separately from the invoice price", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ status: "Processing", amount: "73.56", paidAmount: "0" }), { status: 200 })),
    );
    const inv = await invoiceStatus(cfg, "inv-1");
    expect(inv?.amount).toBe("73.56");
    expect(inv?.paidAmount).toBe("0");
  });

  it("returns null when the invoice cannot be read", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
    expect(await invoiceStatus(cfg, "inv-1")).toBeNull();
  });

  it("returns null when the body has no status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })));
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
