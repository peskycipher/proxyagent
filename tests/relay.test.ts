import { describe, it, expect, afterEach } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer, request, type Server } from "node:http";
import { createServer as createNetServer, connect, type Server as NetServer } from "node:net";
import path from "node:path";

/**
 * The relay is the only way the Worker reaches BTCPay: the server answers on
 * an onion address and workerd has no Tor client. These tests pin the three
 * properties that make it safe to put in front of a payment rail.
 *
 * 1. It refuses to start when Tor is absent or the target is not an onion.
 * 2. It refuses a request without its own token, before opening a socket.
 * 3. It forwards method, path, body, Authorization and response headers
 *    verbatim, and hands the onion hostname to SOCKS unresolved.
 */

const RELAY = path.join(process.cwd(), "scripts/relay/btcpay-relay.mjs");
const children: ChildProcess[] = [];
const servers: Array<Server | NetServer> = [];

afterEach(async () => {
  for (const c of children.splice(0)) c.kill();
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createNetServer();
    s.listen(0, () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

function waitForPort(port: number, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = connect(port, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        resolve();
      });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() > deadline) reject(new Error(`port ${port} never opened`));
        else setTimeout(attempt, 100);
      });
    };
    attempt();
  });
}

function startRelay(env: Record<string, string>) {
  const child = spawn("node", [RELAY], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  return child;
}

function exitWithin(env: Record<string, string>): { code: number | null; stderr: string } {
  const r = spawnSync("node", [RELAY], {
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 8000,
  });
  return { code: r.status, stderr: r.stderr };
}

function get(port: number, urlPath: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }>(
    (resolve) => {
      const req = request({ host: "127.0.0.1", port, path: urlPath, headers, timeout: 8000 }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      });
      req.on("error", () => resolve({ status: 0, body: "error", headers: {} }));
      req.on("timeout", () => {
        req.destroy();
        resolve({ status: 0, body: "timeout", headers: {} });
      });
      req.end();
    },
  );
}

describe("relay startup guards", () => {
  it("refuses to start when the target is not an onion", () => {
    const r = exitWithin({ ONION_URL: "https://pay.example.test", RELAY_TOKEN: "t", TOR_SOCKS: "127.0.0.1:1" });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/onion/);
  });

  it("refuses to start without its own token", () => {
    const r = exitWithin({ ONION_URL: "http://abc.onion", RELAY_TOKEN: "", TOR_SOCKS: "127.0.0.1:1" });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/RELAY_TOKEN/);
  });

  it("refuses to start when Tor does not answer", () => {
    // No fallback path exists, so a dead SOCKS port stops the process rather
    // than letting payment traffic leave on clearnet.
    const r = exitWithin({ ONION_URL: "http://abc.onion", RELAY_TOKEN: "t", TOR_SOCKS: "127.0.0.1:1" });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/tor socks port does not answer/);
  });
});

describe("relay gates and forwarding", () => {
  it("refuses a request without the relay token before opening a socket", async () => {
    const socksPort = await freePort();
    const relayPort = await freePort();
    // A SOCKS listener that accepts and hangs: startup passes, no forward can.
    servers.push(createNetServer(() => {}).listen(socksPort));

    startRelay({ ONION_URL: "http://abc.onion", RELAY_TOKEN: "secret", PORT: String(relayPort), TOR_SOCKS: `127.0.0.1:${socksPort}` });
    await waitForPort(relayPort);

    expect((await get(relayPort, "/api/v1/stores")).status).toBe(401);
    expect((await get(relayPort, "/api/v1/stores", { "x-relay-token": "wrong" })).status).toBe(401);
    expect((await get(relayPort, "/etc/passwd", { "x-relay-token": "secret" })).status).toBe(404);
    const health = await get(relayPort, "/healthz", { "x-relay-token": "secret" });
    expect(health.status).toBe(200);
    expect(health.body.trim()).toBe("ok");
  });

  it("forwards verbatim over socks5h and resolves the onion at the proxy", async () => {
    const socksPort = await freePort();
    const upstreamPort = await freePort();
    const relayPort = await freePort();
    let requestedHost = "";

    // Fake BTCPay: echoes what reached it.
    servers.push(
      createServer((req, res) => {
        let body = "";
        req.on("data", (d) => (body += d));
        req.on("end", () => {
          res.writeHead(201, { "content-type": "application/json", "x-fake": "yes" });
          res.end(
            JSON.stringify({
              method: req.method,
              url: req.url,
              auth: req.headers.authorization,
              body,
            }),
          );
        });
      }).listen(upstreamPort),
    );

    // SOCKS5 that records the requested hostname, then dials the fake BTCPay.
    servers.push(
      createNetServer((socket) => {
        let stage = "greet";
        socket.on("data", (chunk) => {
          if (stage === "greet") {
            socket.write(Buffer.from([5, 0]));
            stage = "req";
            return;
          }
          if (stage === "req") {
            const atyp = chunk[3];
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const len = bytes[4] ?? 0;
            requestedHost =
              atyp === 3 ? bytes.subarray(5, 5 + len).toString() : [...bytes.subarray(4, 8)].join(".");
            socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
            const up = connect(upstreamPort, "127.0.0.1");
            up.on("connect", () => {
              socket.removeAllListeners("data");
              socket.pipe(up);
              up.pipe(socket);
            });
            stage = "done";
          }
        });
      }).listen(socksPort),
    );

    startRelay({
      ONION_URL: "http://abc.onion",
      RELAY_TOKEN: "rel",
      PORT: String(relayPort),
      TOR_SOCKS: `127.0.0.1:${socksPort}`,
    });
    await waitForPort(relayPort);

    const payload = JSON.stringify({ amount: "41.82", currency: "USD" });
    const res = await new Promise<{ status: number; body: string; headers: Record<string, unknown> }>((resolve) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: relayPort,
          path: "/api/v1/stores/store-1/invoices",
          method: "POST",
          headers: {
            "x-relay-token": "rel",
            authorization: "token btcpay-key",
            "content-type": "application/json",
          },
        },
        (up) => {
          let body = "";
          up.on("data", (d) => (body += d));
          up.on("end", () => resolve({ status: up.statusCode ?? 0, body, headers: up.headers }));
        },
      );
      req.end(payload);
    });

    expect(res.status).toBe(201);
    expect(res.headers["x-fake"]).toBe("yes");
    const echoed = JSON.parse(res.body) as { method: string; url: string; auth: string; body: string };
    expect(echoed.method).toBe("POST");
    expect(echoed.url).toBe("/api/v1/stores/store-1/invoices");
    expect(echoed.auth).toBe("token btcpay-key");
    expect(echoed.body).toBe(payload);
    // socks5h: the proxy, not the local resolver, gets the onion name.
    expect(requestedHost).toBe("abc.onion");
  });
});
