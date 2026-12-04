/**
 * BTCPay configuration, parsed from the environment. No transport, no crypto.
 *
 * This lives apart from `btcpay.ts` for one concrete reason: `instrumentation.ts`
 * runs in the Edge runtime, and importing the client there pulled `node:crypto`
 * into a runtime that does not have it. The config decision is pure env parsing,
 * so it can be checked at boot without dragging the HTTP client and its HMAC
 * code into Edge.
 */

export interface BtcpayConfig {
  baseUrl: string;
  storeId: string;
  apiKey: string;
  /**
   * The relay's own credential. Required, not optional: the relay is the only
   * accepted transport, and an unauthenticated relay endpoint is not it.
   */
  relayToken: string;
  /** Bearer for an authenticating relay host (Modal's gateway). */
  gatewayAuth?: string;
}

/** True when the URL names a Tor hidden service. */
export function isOnionUrl(url: string): boolean {
  try {
    return new URL(url).hostname.endsWith(".onion");
  } catch {
    return false;
  }
}

export type BtcpayConfigReading =
  | { ok: true; config: BtcpayConfig }
  | { ok: false; unset: true }
  | { ok: false; unset: false; reason: string; hint: string };

/** One place that decides the rail's shape, so config and its diagnostic agree. */
export function readBtcpayConfig(
  env: Record<string, string | undefined> = process.env,
): BtcpayConfigReading {
  const baseUrl = (env.BTCPAY_URL || "").replace(/\/$/, "");
  const storeId = env.BTCPAY_STORE_ID;
  const apiKey = env.BTCPAY_API_KEY;

  // Nothing set is a normal state (XMR is simply not offered), not a fault.
  if (!baseUrl && !storeId && !apiKey && !env.BTCPAY_RELAY_TOKEN) {
    return { ok: false, unset: true };
  }
  if (!baseUrl || !storeId || !apiKey) {
    return {
      ok: false,
      unset: false,
      reason: "BTCPay is partially configured; XMR stays hidden",
      hint: "set BTCPAY_URL, BTCPAY_STORE_ID, and BTCPAY_API_KEY together",
    };
  }
  if (isOnionUrl(baseUrl)) {
    return {
      ok: false,
      unset: false,
      reason: "BTCPAY_URL is a .onion address; this runtime cannot reach Tor",
      hint: "point BTCPAY_URL at the Tor-side relay",
    };
  }
  // A relay is the only transport this module accepts. http would be a direct
  // hop to some server; an unauthenticated relay is not the configured
  // transport. Both fail closed and hide XMR rather than degrade.
  if (!/^https:\/\//i.test(baseUrl)) {
    return {
      ok: false,
      unset: false,
      reason: "BTCPAY_URL must be the relay's https endpoint",
      hint: "http is a direct hop, and this rail has no direct transport",
    };
  }
  const gatewayAuth = env.BTCPAY_RELAY_AUTH || undefined;
  const relayToken = env.BTCPAY_RELAY_TOKEN;
  if (!relayToken) {
    return {
      ok: false,
      unset: false,
      reason: "BTCPAY_RELAY_TOKEN is required when BTCPAY_URL is a relay",
      hint: "set the relay's own token, not the store key",
    };
  }
  return {
    ok: true,
    config: { baseUrl, storeId, apiKey, relayToken, ...(gatewayAuth ? { gatewayAuth } : {}) },
  };
}

/** Why the BTCPay rail is not usable, or null when it is (or is simply unset). */
export function btcpayConfigProblem(
  env: Record<string, string | undefined> = process.env,
): { message: string; hint: string } | null {
  const read = readBtcpayConfig(env);
  if (read.ok || read.unset) return null;
  return { message: read.reason, hint: read.hint };
}
