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
 * The Tor host is reached through a VPC network binding (a Cloudflare Tunnel to
 * that host's loopback), so the Worker never needs the host's address and the
 * tunnel exposes no public port. `TOR_SOCKS_HOST` remains as an escape hatch for
 * a relay deployed without the binding; the binding wins when present.
 *
 * Secrets (Worker secrets, `wrangler secret put`):
 *   BTCPAY_ONION        the 56-character onion hostname, no scheme
 *   RELAY_TOKEN         the caller's credential, sent as x-relay-token
 * Optional:
 *   TOR_SOCKS_HOST      hostname of a Tor host, used only when no VPC binding
 *   TOR_SOCKS_PORT      optional, default 9050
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

/**
 * A VPC network binding: raw TCP to the tunnel, addressed by host and port on
 * the far side. `connect` has the same shape as `cloudflare:sockets`.
 */
export interface VpcNetwork {
  connect(address: { hostname: string; port: number }): Socket;
}

export interface Env {
  BTCPAY_ONION: string;
  RELAY_TOKEN: string;
  /** Preferred transport: the Tor host's loopback SOCKS listener. */
  TOR_SOCKS?: VpcNetwork;
  /** Fallback transport, only when no VPC binding is configured. */
  TOR_SOCKS_HOST?: string;
  TOR_SOCKS_PORT?: string;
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
      case "forward": {
        // The VPC binding reaches the Tor host's loopback over the tunnel, so
        // there is no public port and no hostname to leak. Without it, fall
        // back to a hostname only if one was configured; otherwise refuse
        // rather than guess a transport.
        const viaVpc = env.TOR_SOCKS;
        if (!viaVpc && !env.TOR_SOCKS_HOST) {
          return new Response("relay misconfigured: no Tor transport\n", { status: 500 });
        }
        return proxyRequest({
          request,
          connect: viaVpc ? viaVpc.connect.bind(viaVpc) : connect,
          socksHost: viaVpc ? "127.0.0.1" : env.TOR_SOCKS_HOST!,
          socksPort: Number(env.TOR_SOCKS_PORT ?? 9050),
          targetHost: env.BTCPAY_ONION,
          targetPort: 80,
          path: decision.path,
        });
      }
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
