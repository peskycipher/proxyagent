import { describe, it, expect } from "vitest";
import { iconFor } from "@/lib/coin-icons";
import { iconUrl } from "@/lib/icon-url";
import { purchasableCoins } from "@/lib/gateway";

/**
 * The invariant is "every coin the picker OFFERS has an icon", not "every wallet
 * in the environment has one".
 *
 * Those diverged when the shop narrowed to XMR: five CryptAPI wallets are still
 * configured, but only XMR is offered, so requiring an icon for each wallet
 * would force keeping assets nothing can display. The test drives the real
 * selector rather than a hand-written list, so it cannot drift from the shop.
 */
function withEnv(env: Record<string, string>, fn: () => void): void {
  const keys = [...Object.keys(env)];
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("CRYPTAPI_WALLETS_") || k.startsWith("BTCPAY_") || k === "OFFERED_COINS") {
      keys.push(k);
      saved[k] = process.env[k];
      delete process.env[k];
    }
  }
  Object.assign(process.env, env);
  try {
    fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

describe("coin-icons coverage", () => {
  it("every coin the picker offers resolves to a non-empty icon URL", () => {
    withEnv(
      {
        // The shipped configuration: XMR through BTCPay, nothing else offered.
        BTCPAY_URL: "https://relay.example",
        BTCPAY_STORE_ID: "store-1",
        BTCPAY_API_KEY: "key-1", // gitleaks:allow
        BTCPAY_RELAY_TOKEN: "relay-token",
        OFFERED_COINS: "xmr",
        // Wallets for coins the shop does not offer. They must not require icons.
        CRYPTAPI_WALLETS_BTC: "bc1q",
        CRYPTAPI_WALLETS_LTC: "ltc1q",
        CRYPTAPI_WALLETS_ZEC: "zs1",
        CRYPTAPI_WALLETS_USDT: "0x",
      },
      () => {
        const coins = purchasableCoins();
        expect(coins).toEqual(["xmr"]);
        for (const coin of coins) {
          const icon = iconFor(coin);
          expect(icon, `no icon registered for offered coin "${coin}"`).toBeDefined();
          expect(iconUrl(icon!), `empty icon URL for "${coin}"`).not.toBe("");
        }
      },
    );
  });

  it("does not carry icons for coins the shop cannot offer", () => {
    // Trimming is the point of this test: an unreachable icon is dead weight and
    // re-enabling a coin should be a visible edit here, not a silent leftover.
    // XMR is the one that must survive, and it must resolve to a usable URL --
    // not an empty string, which is what a broken import would yield.
    const xmr = iconFor("xmr");
    expect(xmr).toBeDefined();
    expect(iconUrl(xmr!)).not.toBe("");
    for (const coin of ["btc", "zec", "ltc", "eth", "doge", "sol", "trc20_usdt", "usdt"]) {
      expect(iconFor(coin), `"${coin}" is no longer offered but still has an icon`).toBeUndefined();
    }
  });

  it("unknown coin yields undefined (caller falls back to letter)", () => {
    expect(iconFor("not_a_coin")).toBeUndefined();
  });
});
