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
 */

import { connect } from "cloudflare:sockets";
import { proxyRequest } from "./socks.js";

export interface Env {
  BTCPAY_ONION: string;
  TOR_SOCKS_HOST: string;
  TOR_SOCKS_PORT?: string;
  RELAY_TOKEN: string;
}

const ALLOWED_PREFIX = "/api/";

function unauthorized(): Response {
  return new Response("unauthorized\n", { status: 401 });
}

const relay = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const token = request.headers.get("x-relay-token");
    if (!token || token !== env.RELAY_TOKEN) return unauthorized();

    const url = new URL(request.url);
    if (url.pathname === "/healthz") {
      return new Response("ok\n", { status: 200 });
    }
    if (!url.pathname.startsWith(ALLOWED_PREFIX)) {
      return new Response("not found\n", { status: 404 });
    }
    if (!/^[a-z2-7]{56}\.onion$/.test(env.BTCPAY_ONION)) {
      return new Response("relay misconfigured: BTCPAY_ONION must be a v3 onion\n", { status: 500 });
    }

    return proxyRequest({
      request,
      connect,
      socksHost: env.TOR_SOCKS_HOST,
      socksPort: Number(env.TOR_SOCKS_PORT ?? 9050),
      targetHost: env.BTCPAY_ONION,
      targetPort: 80,
      path: url.pathname + url.search,
    });
  },
};

export default relay;
