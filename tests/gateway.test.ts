import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Env-var NAMES read via process.env; test values are fake wallets ("bc1qxtest"). No credentials in this file.
const WALLETS = ["CRYPTAPI_WALLETS_BTC", "CRYPTAPI_WALLETS_TRC20_USDT"]; // gitleaks:allow
// The operator's shell may export real CRYPTAPI_WALLETS_* vars (ltc, sol, zec):
// scrub them per-test so the two fixture wallets fully determine acceptedCoins().
const ENV_WALLET_KEYS = Object.keys(process.env).filter((k) => k.startsWith("CRYPTAPI_WALLETS_"));

describe("coin id -> CryptAPI ticker mapping", () => {
  let gateway: typeof import("@/lib/gateway");

  beforeEach(async () => {
    for (const k of ENV_WALLET_KEYS) delete process.env[k];
    process.env.CRYPTAPI_WALLETS_BTC = "bc1qxtest";
    process.env.CRYPTAPI_WALLETS_TRC20_USDT = "TXtest";
    gateway = await import("@/lib/gateway");
  });

  afterEach(() => {
    for (const k of [...WALLETS, ...ENV_WALLET_KEYS]) delete process.env[k];
    delete process.env.OFFERED_COINS;
  });

  it("maps network-qualified coin ids to CryptAPI ticker paths", () => {
    expect(gateway.tickerFor("trc20_usdt")).toBe("trc20/usdt");
    expect(gateway.tickerFor("btc")).toBe("btc");
    expect(gateway.tickerFor("zec")).toBe("zec");
  });

  it("maps Solana to its network/token form (bare sol 404s on /create/)", () => {
    expect(gateway.tickerFor("sol")).toBe("sol/sol");
  });

  it("accepts and resolves payout wallets for network-qualified coins", () => {
    expect(gateway.acceptedCoins().sort()).toEqual(["btc", "trc20_usdt"]);
    expect(gateway.payoutWalletFor("trc20_usdt")).toBe("TXtest");
    expect(gateway.payoutWalletFor("btc")).toBe("bc1qxtest");
    expect(gateway.payoutWalletFor("sol")).toBeUndefined();
  });

  it("narrows the picker to OFFERED_COINS without hiding configured wallets", () => {
    // Two decisions: a coin has a wallet (purchasable at all) versus whether the
    // shop offers it. Hiding a coin must not require deleting a secret.
    delete process.env.OFFERED_COINS;
    expect(gateway.purchasableCoins().sort()).toEqual(["btc", "trc20_usdt"]);

    process.env.OFFERED_COINS = "btc";
    expect(gateway.purchasableCoins()).toEqual(["btc"]);
    // The narrowed-out coin keeps its wallet: the config is unchanged.
    expect(gateway.payoutWalletFor("trc20_usdt")).toBe("TXtest");

    process.env.OFFERED_COINS = "btc, trc20_usdt";
    expect(gateway.purchasableCoins().sort()).toEqual(["btc", "trc20_usdt"]);
    delete process.env.OFFERED_COINS;
  });

  it("does not let OFFERED_COINS offer a coin that has no wallet", () => {
    // Naming a coin is not configuring it: an unconfigured coin stays absent,
    // so a typo in the list cannot advertise a rail that cannot take payment.
    process.env.OFFERED_COINS = "btc,doge";
    expect(gateway.purchasableCoins()).toEqual(["btc"]);
    delete process.env.OFFERED_COINS;
  });

  it("convertUsdToCoin parses string value_coin and returns null on failure", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "success", value_coin: "0.00003603" }), { status: 200 }))
      .mockResolvedValueOnce(new Response("{\"status\":\"error\"}", { status: 400 }))
      .mockRejectedValueOnce(new Error("network down"));
    vi.stubGlobal("fetch", fetchMock);
    try {
      expect(await gateway.convertUsdToCoin("btc", 3.02)).toBeCloseTo(0.00003603, 10);
      expect(await gateway.convertUsdToCoin("btc", 3.02)).toBeNull();
      expect(await gateway.convertUsdToCoin("btc", 3.02)).toBeNull();
      expect(await gateway.convertUsdToCoin("btc", 0)).toBeNull(); // invalid input, no fetch
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls[0][0]).toContain("/btc/convert/?value=3.02&from=USD");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("usdCentsFromConvertJson parses USD values and rejects junk", () => {
    expect(gateway.usdCentsFromConvertJson('{"USD": "3.20"}')).toBe(320);
    expect(gateway.usdCentsFromConvertJson('{"USD": 15.90, "EUR": "14.60"}')).toBe(1590);
    expect(gateway.usdCentsFromConvertJson('{"EUR": "14.60"}')).toBeNull();
    expect(gateway.usdCentsFromConvertJson("not json")).toBeNull();
    expect(gateway.usdCentsFromConvertJson(null)).toBeNull();
  });

  it("getGatewayLogs returns parsed callbacks and null on failure", async () => {
    const good = {
      status: "success",
      callbacks: [
        {
          txid_in: "tx1",
          result: "sent",
          value_coin: 0.01,
          logs: [{ request_url: "https://site.example/cb?uuid=u1&pending=0" }],
        },
        { result: "pending", value_coin: 0.02 },
      ],
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(good), { status: 200 }))
      .mockResolvedValueOnce(new Response("error", { status: 500 }))
      .mockRejectedValueOnce(new Error("network down"));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const logs = await gateway.getGatewayLogs("btc", "https://site.example/cb");
      expect(logs).toHaveLength(2);
      expect(logs![0]).toEqual({
        txidIn: "tx1",
        result: "sent",
        valueCoin: 0.01,
        requestUrl: "https://site.example/cb?uuid=u1&pending=0",
      });
      expect(logs![1].requestUrl).toBeNull();
      expect(await gateway.getGatewayLogs("btc", "https://site.example/cb")).toBeNull();
      expect(await gateway.getGatewayLogs("btc", "https://site.example/cb")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
describe("senderIpAllowed (optional CryptAPI sender-IP allowlist)", () => {
  let gateway: typeof import("@/lib/gateway");

  beforeEach(async () => {
    gateway = await import("@/lib/gateway");
  });

  afterEach(() => {
    delete process.env.CRYPTAPI_ALLOWED_IPS;
  });

  it("allows any sender when the allowlist is unset", () => {
    delete process.env.CRYPTAPI_ALLOWED_IPS;
    expect(gateway.senderIpAllowed("51.77.105.132")).toBe(true);
    expect(gateway.senderIpAllowed("203.0.113.9")).toBe(true);
    expect(gateway.senderIpAllowed(null)).toBe(true);
  });

  it("filters by the configured list and rejects unknown or missing IPs", () => {
    process.env.CRYPTAPI_ALLOWED_IPS = "51.77.105.132, 135.125.112.47";
    expect(gateway.senderIpAllowed("51.77.105.132")).toBe(true);
    expect(gateway.senderIpAllowed("135.125.112.47")).toBe(true);
    expect(gateway.senderIpAllowed("203.0.113.9")).toBe(false);
    expect(gateway.senderIpAllowed(null)).toBe(false);
  });
});

describe("convertFiat (USD -> display currency)", () => {
  let gateway: typeof import("@/lib/gateway");

  beforeEach(async () => {
    gateway = await import("@/lib/gateway");
  });

  it("converts USD to the requested fiat via the global convert endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ value_coin: "0.92" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      expect(await gateway.convertFiat(3.02, "EUR")).toBeCloseTo(0.92, 10);
      expect(fetchMock.mock.calls[0][0]).toContain("/convert/?value=3.02&from=usd&to=eur");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns null on failure or invalid input", async () => {
    const fetchMock = vi.fn(async () => new Response("error", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      expect(await gateway.convertFiat(10, "EUR")).toBeNull();
      expect(await gateway.convertFiat(0, "EUR")).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1); // invalid input never fetches
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("coinToUsd (coin -> USD reconciliation fallback)", () => {
  let gateway: typeof import("@/lib/gateway");

  beforeEach(async () => {
    gateway = await import("@/lib/gateway");
  });

  it("converts a coin amount to USD via the global convert endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ value_coin: "102.5" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      expect(await gateway.coinToUsd("btc", 0.001)).toBeCloseTo(102.5, 10);
      expect(fetchMock.mock.calls[0][0]).toContain("/convert/?value=0.001&from=btc&to=usd");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns null on failure or invalid input", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("network down");
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      expect(await gateway.coinToUsd("btc", 0.001)).toBeNull(); // fetch throws
      expect(await gateway.coinToUsd("btc", 0)).toBeNull(); // invalid input, no fetch
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
