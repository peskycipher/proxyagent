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
 *   RELAY_TOKEN      required. Callers must send `x-relay-token: <token>`,
 *                    except /healthz which takes it as a bearer token, so a
 *                    probe can carry one secret. The relay never sees the
 *                    BTCPay API key as its own credential and forwards the
 *                    app's Authorization header untouched.
 *   UPSTREAM_TIMEOUT ms, default 60000. Tor adds latency; keep this generous.
 *
 * Fail-closed rules, each of which the tests cover:
 *   - No ONION_URL or a non-onion ONION_URL refuses to start.
 *   - An unreachable SOCKS port refuses to start; there is no direct fallback,
 *     because a fallback would put payment traffic on clearnet silently.
 *   - Any request without the expected bearer token is refused before a
 *     socket is opened.
 */

import { createServer } from "node:http";
import { connect as netConnect } from "node:net";
import { request as httpRequest } from "node:http";
import { logger } from "./relay-log.mjs";

const ONION_URL = process.env.ONION_URL ?? "";
const PORT = Number(process.env.PORT ?? 8080);
const TOR_SOCKS = process.env.TOR_SOCKS ?? "127.0.0.1:9050";
const RELAY_TOKEN = process.env.RELAY_TOKEN ?? "";
const UPSTREAM_TIMEOUT = Number(process.env.UPSTREAM_TIMEOUT ?? 60_000);

function isOnion(url) {
  try {
    return new URL(url).hostname.endsWith(".onion");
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
  const raw = Buffer.from(body + "\n");
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "content-length": raw.length });
  res.end(raw);
}

/** The relay's own credential, separate from the BTCPay API key. */
function relayToken(req) {
  const header = req.headers["x-relay-token"];
  if (typeof header === "string" && header) return header;
  const auth = req.headers.authorization ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  return m ? m[1].trim() : null;
}

const socks = parseSocks(TOR_SOCKS);

function start() {
  if (!ONION_URL || !isOnion(ONION_URL)) {
    logger.error("refusing to start: ONION_URL must be a .onion URL", { got: ONION_URL ? "non-onion" : "unset" });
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
    logger.info("tor socks reachable", { socks: TOR_SOCKS, onion: new URL(ONION_URL).hostname });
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
    const token = relayToken(req);
    if (token !== RELAY_TOKEN) {
      logger.warn("refused: bad relay token", { path: req.url });
      send(res, 401, "unauthorized");
      return;
    }
    if (req.url === "/healthz") {
      send(res, 200, "ok");
      return;
    }
    if (!req.url?.startsWith("/api/")) {
      send(res, 404, "not found");
      return;
    }

    const path = req.url;
    const started = Date.now();
    let socket;
    try {
      socket = await socksConnect(socks, upstream.hostname, Number(upstream.port || 80), UPSTREAM_TIMEOUT);
    } catch (e) {
      logger.error("upstream connect failed", { path, error: e.message });
      send(res, 502, "relay could not reach the onion");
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
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
        up.on("end", () => {
          logger.info("proxied", { path, status: up.statusCode, ms: Date.now() - started });
        });
      },
    );
    proxied.on("timeout", () => {
      proxied.destroy(new Error("upstream timeout"));
    });
    proxied.on("error", (e) => {
      logger.error("upstream request failed", { path, error: e.message });
      if (!res.headersSent) send(res, 502, "relay upstream error");
      else res.destroy();
    });
    req.pipe(proxied);
  }).listen(PORT, () => {
    logger.info("relay listening", { port: PORT, onion: upstream.hostname });
  });
}

start();
