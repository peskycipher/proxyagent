#!/usr/bin/env node
/**
 * BTCPay Tor relay.
 *
 * The BTCPay server answers only on its onion address, and the Worker runtime
 * cannot open a Tor circuit: workerd has no SOCKS client and cannot resolve a
 * `.onion` name. This process sits on a host that does have Tor, and forwards
 * requests to the onion over SOCKS5h, so the hostname is resolved inside Tor
 * and never sent to public DNS.
 *
 * The app calls this relay over HTTPS and never learns the onion.
 *
 *   Worker  --https-->  relay  --socks5h-->  tor  -->  <onion>.onion
 *
 * Contract with the app:
 *   - Paths under /api/ are forwarded unchanged to <onion>/api/...
 *   - The app's Authorization header is forwarded unchanged. The relay adds no
 *     credential and logs none.
 *   - Responses stream back verbatim, status and body.
 *
 * Env:
 *   ONION_URL        required, e.g. http://<56>.onion
 *   PORT             default 8080
 *   TOR_SOCKS        default 127.0.0.1:9050
 *   RELAY_TOKEN      required. Every request must carry `x-relay-token`.
 *                    The relay never sees the BTCPay API key as its own
 *                    credential and forwards the app's Authorization header
 *                    untouched.
 *   UPSTREAM_TIMEOUT ms, default 60000. Tor adds latency; keep this generous.
 *
 * Admission is `admit()` below: the same decision the Worker edition runs
 * (workers/btcpay-relay/src/gate.ts), held equal by tests/relay-conformance.
 * The onion is validated at startup here because this process can fail early;
 * the Worker receives its secrets at runtime and refuses per request instead.
 *
 * Fail-closed rules, each of which the tests cover:
 *   - No ONION_URL or a non-v3 ONION_URL refuses to start.
 *   - An unreachable SOCKS port refuses to start; there is no direct fallback,
 *     because a fallback would put payment traffic on clearnet silently.
 *   - Any request without the expected bearer token is refused before a
 *     socket is opened.
 *
 * Anonymity, on the response path:
 *   - The onion never appears in a log line. Neither `tor socks reachable` nor
 *     `relay listening` names it; a log is the easiest place for an address to
 *     escape a Tor-only system, and these lines go to the same pipeline as the
 *     app's.
 *   - `Onion-Location` and any header value containing an onion are dropped
 *     from the response (see `leaksOnion`). BTCPay advertises its own onion on
 *     proxied responses, and a redirect's `Location` can carry the same name.
 *     The Worker edition applies the same rule.
 */

import { createServer } from "node:http";
import { connect as netConnect } from "node:net";
import { request as httpRequest } from "node:http";
import { pathToFileURL } from "node:url";
import { logger } from "./relay-log.mjs";

const ONION_URL = process.env.ONION_URL ?? "";
const PORT = Number(process.env.PORT ?? 8080);
const TOR_SOCKS = process.env.TOR_SOCKS ?? "127.0.0.1:9050";
const RELAY_TOKEN = process.env.RELAY_TOKEN ?? "";
const UPSTREAM_TIMEOUT = Number(process.env.UPSTREAM_TIMEOUT ?? 60_000);
/** Largest JSON body the relay will buffer to scrub. Invoices are ~1 KiB. */
const MAX_SCRUB_BYTES = 256 * 1024;

/**
 * Address the relay accepts on. Node's `listen(port)` with no host binds to
 * `::` (IPv6 any) only, which an IPv4 client cannot reach. A plain-HTTP hop in
 * front of a Tor host is exactly that kind of client, so the default is IPv4
 * any. Override with LISTEN_HOST=:: when the caller is IPv6-only.
 */
const LISTEN_HOST = process.env.LISTEN_HOST ?? "0.0.0.0";

/** A v3 onion name: 56 base32 characters and the `.onion` suffix. */
const ONION_V3 = /^[a-z2-7]{56}\.onion$/;

/**
 * True when a response header would name the hidden service. BTCPay emits
 * `Onion-Location` (its own advertised onion) on proxied responses, and any
 * redirect it sets can carry the onion in `Location`. Either would hand the
 * server's identity to the caller, so both are dropped here rather than being
 * left to every consumer to ignore.
 *
 * The Worker edition implements the same rule in `workers/btcpay-relay/src/socks.ts`;
 * `tests/relay-conformance.test.ts` runs one table against both copies.
 */
export function leaksOnion(name, value) {
  if (name.toLowerCase() === "onion-location") return true;
  const text = Array.isArray(value) ? value.join(",") : String(value ?? "");
  return /[a-z2-7]{56}\.onion/i.test(text);
}

/** Response headers with anything naming the onion removed. */
function scrubbedHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!leaksOnion(name, value)) out[name] = value;
  }
  return out;
}

/**
 * Allow-list for payment methods and coins, enforced on the response body.
 *
 * The store must sell only XMR through this rail. Whether other methods appear
 * is a store setting the app cannot see, and BTCPay echoes its enabled methods
 * in more than one shape: a bare array from `/payment-methods`, `paymentMethods`
 * inside an invoice, and `checkout.defaultPaymentMethod`. Every one of those is
 * filtered here so a BTC or Lightning method cannot reach the client -- or a
 * future caller that logs a response.
 *
 * Matching is on the method id, which is the only field BTCPay guarantees to be
 * a *method* ("XMR-CHAIN"); `currency` alone cannot distinguish BTC from
 * BTC-LN. An entry whose id is absent is dropped rather than trusted.
 */
export const ALLOWED_PAYMENT_METHODS = Object.freeze(["XMR-CHAIN"]);

/** True when an id names an allowed method (exact match, case-insensitive). */
export function allowedPaymentMethod(id) {
  const want = String(id ?? "").toUpperCase();
  return ALLOWED_PAYMENT_METHODS.some((m) => m === want);
}

/**
 * True when an entry names a payment method this rail may not expose.
 *
 * Only an entry that actually claims to BE a method is filtered. BTCPay reuses
 * plural list keys for several shapes: `paymentMethods` holds methods, but a
 * method's own `payments` holds individual transactions, and each of those has
 * no `paymentMethodId`. Treating every array entry as a method deleted those
 * transactions -- which is where `confirmations` lives, so the count the UI
 * needs vanished before the app could read it.
 */
function isDisallowedMethod(obj) {
  const id = obj?.paymentMethodId;
  // Not a method at all: leave it for the walker to descend into.
  if (typeof id !== "string") return false;
  return !allowedPaymentMethod(id);
}

/**
 * Remove every payment method except the allow-list, and every field that names
 * the hidden service, from a JSON response body.
 *
 * Only JSON is touched, and only these keys are rewritten; the rest of the
 * document is preserved by re-serialising. A non-JSON or unparseable body is
 * returned unchanged, so no path is ever corrupted by this.
 */
export function scrubResponseBody(buffer, contentType) {
  if (!/json/i.test(String(contentType ?? ""))) return buffer;
  let parsed;
  try {
    parsed = JSON.parse(buffer.toString("utf8"));
  } catch {
    return buffer;
  }

  const walk = (node) => {
    if (Array.isArray(node)) {
      // Filter only entries that identify as a method. A transaction list has no
      // method ids, so it passes through untouched and the walker still descends
      // into each entry.
      const kept = node.filter((entry) => !isDisallowedMethod(entry));
      kept.forEach(walk);
      if (kept.length !== node.length) {
        node.length = 0;
        node.push(...kept);
      }
      return;
    }
    if (!node || typeof node !== "object") return;

    for (const [key, value] of Object.entries(node)) {
      if (key === "paymentMethods" && Array.isArray(value)) {
        node[key] = value.filter((entry) => !isDisallowedMethod(entry));
        walk(node[key]);
        continue;
      }
      if (key === "defaultPaymentMethod" && typeof value === "string") {
        if (!allowedPaymentMethod(value)) delete node[key];
        continue;
      }
      if (ONION_IN_VALUE.test(String(value ?? ""))) {
        // checkoutLink and any other link built from BTCPay's external URL.
        delete node[key];
        continue;
      }
      if (value && typeof value === "object") walk(value);
    }
  };

  walk(parsed);
  return Buffer.from(JSON.stringify(parsed), "utf8");
}

const ONION_IN_VALUE = /[a-z2-7]{56}\.onion/i;

/** True when the URL names a v3 onion. Mirrors the Worker gate's predicate. */
function isOnion(url) {
  try {
    return ONION_V3.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

function parseSocks(addr) {
  const [host, port] = addr.includes(":") ? addr.split(":") : [addr, "9050"];
  return { host, port: Number(port) };
}

/**
 * A minimal SOCKS5 client that hands the target hostname to Tor unresolved
 * (`socks5h` semantics). Node's http.request has no proxy option; this is the
 * seam it lacks.
 */
function socksConnect(socks, hostname, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: socks.host, port: socks.port });
    const fail = (err) => {
      socket.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error("socks connect timeout")), timeoutMs);
    socket.once("error", (e) => {
      clearTimeout(timer);
      fail(e);
    });
    socket.once("connect", () => {
      // greeting: SOCKS5, one method, no auth
      socket.write(Buffer.from([0x05, 0x01, 0x00]));
    });

    let stage = "greeting";
    let buf = Buffer.alloc(0);

    socket.on("data", function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greeting") {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x00) return fail(new Error("socks: auth method refused"));
        buf = buf.subarray(2);
        stage = "connect";
        const name = Buffer.from(hostname, "utf8");
        socket.write(
          Buffer.concat([
            Buffer.from([0x05, 0x01, 0x00, 0x03, name.length]),
            name,
            Buffer.from([(port >> 8) & 0xff, port & 0xff]),
          ]),
        );
      }
      if (stage === "connect") {
        if (buf.length < 5) return;
        if (buf[0] !== 0x05) return fail(new Error("socks: bad version in reply"));
        if (buf[1] !== 0x00) {
          const reasons = {
            1: "general failure",
            2: "connection not allowed",
            3: "network unreachable",
            4: "host unreachable",
            5: "connection refused",
            6: "TTL expired",
            7: "command not supported",
            8: "address type not supported",
          };
          return fail(new Error(`socks: ${reasons[buf[1]] ?? "error " + buf[1]}`));
        }
        const atyp = buf[3];
        const addrLen = atyp === 0x01 ? 4 : atyp === 0x04 ? 16 : buf[4] + 1;
        const total = 4 + addrLen + 2;
        if (buf.length < total) return;
        socket.removeListener("data", onData);
        clearTimeout(timer);
        // Anything already buffered past the reply belongs to the tunnel.
        const rest = buf.subarray(total);
        if (rest.length) socket.unshift(rest);
        resolve(socket);
        return;
      }
    });
  });
}

function send(res, status, body) {
  const raw = Buffer.from(body);
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "content-length": raw.length });
  res.end(raw);
}

/**
 * Admission: the one decision this relay and the Worker edition both run.
 *
 * Inputs are the two facts the decision depends on — the presented credential
 * and the request path — so this stays pure and testable in Node. The onion is
 * checked at startup here (see `start()`); the Worker checks it per request
 * because its secret arrives at runtime.
 */
export function admit(request, config) {
  // An absent or empty header is a refusal even when the configured secret is
  // empty: an unset secret must fail closed, not accept an empty header.
  if (!request.token || request.token !== config.relayToken) {
    return { kind: "refuse", status: 401, body: "unauthorized\n" };
  }
  const url = new URL(request.path, "http://relay.internal");
  if (url.pathname === "/healthz") return { kind: "health" };
  if (!url.pathname.startsWith("/api/")) {
    return { kind: "refuse", status: 404, body: "not found\n" };
  }
  return { kind: "forward", path: url.pathname + url.search };
}

const socks = parseSocks(TOR_SOCKS);

function start() {
  if (!ONION_URL || !isOnion(ONION_URL)) {
    logger.error("refusing to start: ONION_URL must be a v3 .onion URL", { got: ONION_URL ? "non-v3-onion" : "unset" });
    process.exit(1);
  }
  if (!RELAY_TOKEN) {
    logger.error("refusing to start: RELAY_TOKEN is required");
    process.exit(1);
  }

  // Prove Tor answers before accepting traffic. No fallback path exists.
  const probe = netConnect({ host: socks.host, port: socks.port });
  probe.setTimeout(5_000);
  probe.once("connect", () => {
    probe.destroy();
    logger.info("tor socks reachable", { socks: TOR_SOCKS });
    listen();
  });
  probe.once("timeout", () => {
    logger.error("refusing to start: tor socks port does not answer", { socks: TOR_SOCKS });
    process.exit(1);
  });
  probe.once("error", (e) => {
    logger.error("refusing to start: tor socks port does not answer", { socks: TOR_SOCKS, error: e.message });
    process.exit(1);
  });
}

function listen() {
  const upstream = new URL(ONION_URL);
  createServer(async (req, res) => {
    const header = req.headers["x-relay-token"];
    const decision = admit(
      { token: typeof header === "string" && header ? header : null, path: req.url ?? "/" },
      { relayToken: RELAY_TOKEN, onion: upstream.hostname },
    );
    if (decision.kind === "refuse") {
      logger.warn("refused", { path: req.url, status: decision.status });
      send(res, decision.status, decision.body);
      return;
    }
    if (decision.kind === "health") {
      send(res, 200, "ok\n");
      return;
    }

    const path = decision.path;
    const started = Date.now();
    let socket;
    try {
      socket = await socksConnect(socks, upstream.hostname, Number(upstream.port || 80), UPSTREAM_TIMEOUT);
    } catch (e) {
      logger.error("upstream connect failed", { path, error: e.message });
      send(res, 502, "relay could not reach the onion\n");
      return;
    }

    const proxied = httpRequest(
      {
        createConnection: () => socket,
        method: req.method,
        path,
        headers: { ...req.headers, host: upstream.hostname },
        timeout: UPSTREAM_TIMEOUT,
      },
      (up) => {
        const headers = scrubbedHeaders(up.headers);
        const ctype = up.headers["content-type"];
        const declared = Number(up.headers["content-length"] ?? NaN);
        // Scrub JSON bodies; stream anything else or anything large.
        const scrubbable =
          /json/i.test(String(ctype ?? "")) &&
          Number.isFinite(declared) &&
          declared <= MAX_SCRUB_BYTES;

        if (!scrubbable) {
          res.writeHead(up.statusCode ?? 502, headers);
          up.pipe(res);
          up.on("end", () => {
            logger.info("proxied", { path, status: up.statusCode, ms: Date.now() - started });
          });
          return;
        }

        const parts = [];
        let size = 0;
        up.on("data", (chunk) => {
          size += chunk.length;
          if (size > MAX_SCRUB_BYTES) {
            // Unexpected growth: stop buffering and stream what is left rather
            // than holding an unbounded body in memory.
            res.writeHead(up.statusCode ?? 502, headers);
            for (const part of parts) res.write(part);
            up.pipe(res);
            return;
          }
          parts.push(chunk);
        });
        up.on("end", () => {
          if (res.headersSent) return;
          const body = scrubResponseBody(Buffer.concat(parts), ctype);
          res.writeHead(up.statusCode ?? 502, {
            ...headers,
            "content-length": String(body.length),
          });
          res.end(body);
          logger.info("proxied", { path, status: up.statusCode, ms: Date.now() - started });
        });
      },
    );
    proxied.on("timeout", () => {
      proxied.destroy(new Error("upstream timeout"));
    });
    proxied.on("error", (e) => {
      logger.error("upstream request failed", { path, error: e.message });
      if (!res.headersSent) send(res, 502, "relay upstream error\n");
      else res.destroy();
    });
    req.pipe(proxied);
  }).listen(PORT, LISTEN_HOST, () => {
    logger.info("relay listening", { port: PORT, host: LISTEN_HOST });
  });
}

// Run only as a program: the conformance suite imports `admit` from this file.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) start();
