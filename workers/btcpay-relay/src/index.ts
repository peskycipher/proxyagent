/**
 * BTCPay Tor relay, Worker edition.
 *
 * The BTCPay server answers only on its onion. This Worker sits between the app
 * and a Tor SOCKS endpoint on a separate small host, so the app can reach the
 * onion without the Worker learning or exposing the server's address.
 *
 *   app --> this Worker --socks5h--> Tor host --> <onion>.onion
 *
 * Why a Worker and not a VPS: the Worker's outbound address is a shared
 * Cloudflare egress address. Nobody holds "this BTCPay server" and "this onion"
 * together. The Worker never sees the onion's IP, only the onion name.
 *
 * The Tor host is reached as a hostname because the runtime refuses loopback
 * and private addresses. Give it a public DNS name with TLS termination in
 * front, or a hostname that resolves to the Tor host.
 *
 * Secrets (Worker secrets, `wrangler secret put`):
 *   BTCPAY_ONION        the 56-character onion hostname, no scheme
 *   TOR_SOCKS_HOST      hostname of the Tor host
 *   TOR_SOCKS_PORT      optional, default 9050
 *   RELAY_TOKEN         the caller's credential, sent as x-relay-token
 *
 * The app keeps BTCPAY_API_KEY. It is forwarded to BTCPay untouched, so this
 * Worker never holds the store key.
 *
 * Admission lives in `gate.ts`, which decides over (request, config) with no
 * I/O. This module only translates that decision into a transport call or a
 * Response.
 */

import { connect } from "cloudflare:sockets";
import { admit, type GateDecision } from "./gate.js";
import { proxyRequest } from "./socks.js";

export interface Env {
  BTCPAY_ONION: string;
  TOR_SOCKS_HOST: string;
  TOR_SOCKS_PORT?: string;
  RELAY_TOKEN: string;
}

const relay = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const decision: GateDecision = admit(request, {
      relayToken: env.RELAY_TOKEN,
      onion: env.BTCPAY_ONION,
    });

    switch (decision.kind) {
      case "refuse":
        return new Response(decision.body, { status: decision.status });
      case "health":
        return new Response("ok\n", { status: 200 });
      case "forward":
        return proxyRequest({
          request,
          connect,
          socksHost: env.TOR_SOCKS_HOST,
          socksPort: Number(env.TOR_SOCKS_PORT ?? 9050),
          targetHost: env.BTCPAY_ONION,
          targetPort: 80,
          path: decision.path,
        });
      default: {
        // Every decision kind is translated above; a new one must be handled
        // here before it can compile.
        const unhandled: never = decision;
        throw new Error(`unhandled gate decision: ${JSON.stringify(unhandled)}`);
      }
    }
  },
};

export default relay;
