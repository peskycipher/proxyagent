/**
 * Admission for the BTCPay Tor relay.
 *
 * Every rule that decides whether a request may open a tunnel lives here, in
 * one pure function over (request, config). The Worker's `fetch` translates the
 * result: a `forward` becomes a tunnel, a `refuse` becomes its status and body,
 * a `health` becomes the probe answer. No policy sits above this module.
 *
 * The module imports no socket and no Workers global, so the rules run in Node.
 *
 * Precedence is deliberate. The caller's credential is checked first, so a
 * request without it learns nothing about this relay's configuration.
 * `/healthz` and the path check follow: neither forwards, so neither needs a
 * valid target. The onion is validated last, at the point where a request
 * would actually leave for it.
 */

export interface GateConfig {
  /** The caller's credential, compared against `x-relay-token`. */
  relayToken: string;
  /** The v3 onion hostname requests are forwarded to. Never resolved here. */
  onion: string;
}

export type GateDecision =
  | { readonly kind: "forward"; readonly path: string }
  | { readonly kind: "health" }
  | { readonly kind: "refuse"; readonly status: number; readonly body: string };

const ALLOWED_PREFIX = "/api/";

/** A v3 onion name: 56 base32 characters and the `.onion` suffix. */
const ONION_V3 = /^[a-z2-7]{56}\.onion$/;

type Refusal = Extract<GateDecision, { kind: "refuse" }>;

function refuse(status: number, body: string): Refusal {
  return { kind: "refuse", status, body };
}

/**
 * Decide what a request is allowed to do. No I/O: the answer depends only on
 * the request's token, path, and query, and on the configured token and target.
 */
export function admit(request: Request, config: GateConfig): GateDecision {
  // An absent or empty header is a refusal even when the configured secret is
  // empty: an unset secret must fail closed, not accept `x-relay-token: `.
  const presented = request.headers.get("x-relay-token");
  if (!presented || presented !== config.relayToken) {
    return refuse(401, "unauthorized\n");
  }

  const url = new URL(request.url);
  if (url.pathname === "/healthz") return { kind: "health" };

  if (!url.pathname.startsWith(ALLOWED_PREFIX)) {
    return refuse(404, "not found\n");
  }

  if (!ONION_V3.test(config.onion)) {
    return refuse(500, "relay misconfigured: BTCPAY_ONION must be a v3 onion\n");
  }

  return { kind: "forward", path: url.pathname + url.search };
}
