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
/** A v3 onion name, the only shape both relays accept. */
const ONION = `${"a".repeat(56)}.onion`;
const ONION_URL = `http://${ONION}`;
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
  // Keep every log line: the relay's own logs are a place the onion must never
  // appear, so the tests need to read them.
  let output = "";
  child.stdout?.on("data", (d: Buffer) => (output += d.toString()));
  child.stderr?.on("data", (d: Buffer) => (output += d.toString()));
  return { child, output: () => output };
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
    const r = exitWithin({ ONION_URL, RELAY_TOKEN: "", TOR_SOCKS: "127.0.0.1:1" });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/RELAY_TOKEN/);
  });

  it("refuses to start when Tor does not answer", () => {
    // No fallback path exists, so a dead SOCKS port stops the process rather
    // than letting payment traffic leave on clearnet.
    const r = exitWithin({ ONION_URL, RELAY_TOKEN: "t", TOR_SOCKS: "127.0.0.1:1" });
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

    startRelay({ ONION_URL, RELAY_TOKEN: "secret", PORT: String(relayPort), TOR_SOCKS: `127.0.0.1:${socksPort}` });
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

    const relay = startRelay({
      ONION_URL,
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
    expect(requestedHost).toBe(ONION);

    // The onion is what the relay is for; it must not also appear in a log.
    const logs = relay.output();
    expect(logs).toContain("relay listening");
    expect(logs).not.toContain(ONION);
    expect(logs).not.toContain(ONION.split(".")[0]);
  });

  it("keeps XMR, drops other methods, and strips the onion link from the body", async () => {
    // The store sells only XMR here. BTCPay echoes its enabled methods in the
    // response body, which a header scrub cannot see, so the body is filtered.
    const socksPort = await freePort();
    const upstreamPort = await freePort();
    const relayPort = await freePort();
    const onion = `${"f".repeat(56)}.onion`;

    servers.push(
      createServer((_req, res) => {
        const body = JSON.stringify({
          id: "inv-1",
          amount: "41.82",
          status: "New",
          checkoutLink: `http://${onion}/i/inv-1`,
          paymentMethods: [
            { paymentMethodId: "XMR-CHAIN", currency: "XMR", destination: "8ABC" },
            { paymentMethodId: "BTC-CHAIN", currency: "BTC", destination: "bc1q" },
            { paymentMethodId: "BTC-LN", currency: "BTC", paymentLink: "lnbc1" },
          ],
          checkout: {
            defaultPaymentMethod: "BTC-CHAIN",
            paymentMethods: [{ paymentMethodId: "BTC-CHAIN" }],
            redirectURL: "https://app.test/portal",
          },
        });
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
        res.end(body);
      }).listen(upstreamPort),
    );
    servers.push(
      createNetServer((socket) => {
        let stage = "greet";
        socket.on("data", () => {
          if (stage === "greet") {
            socket.write(Buffer.from([5, 0]));
            stage = "req";
            return;
          }
          if (stage !== "req") return;
          socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          const up = connect(upstreamPort, "127.0.0.1");
          up.on("connect", () => {
            socket.removeAllListeners("data");
            socket.pipe(up);
            up.pipe(socket);
          });
          stage = "done";
        });
      }).listen(socksPort),
    );

    startRelay({ ONION_URL, RELAY_TOKEN: "rel", PORT: String(relayPort), TOR_SOCKS: `127.0.0.1:${socksPort}` });
    await waitForPort(relayPort);

    const res = await get(relayPort, "/api/v1/stores/store-1/invoices", { "x-relay-token": "rel" });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as Record<string, unknown>;

    // The onion never reaches the caller, in any field.
    expect(res.body).not.toContain(onion);
    expect(body.checkoutLink).toBeUndefined();

    // Only the XMR method survives, and its payable fields are intact.
    const methods = body.paymentMethods as Array<Record<string, string>>;
    expect(methods.map((m) => m.paymentMethodId)).toEqual(["XMR-CHAIN"]);
    expect(methods[0]!.destination).toBe("8ABC");

    // A default pointing at a removed method is removed, not left dangling.
    const checkout = body.checkout as Record<string, unknown>;
    expect(checkout.defaultPaymentMethod).toBeUndefined();
    expect(checkout.paymentMethods).toEqual([]);
    // Unrelated data is preserved: the scrub is not a wholesale rewrite.
    expect(checkout.redirectURL).toBe("https://app.test/portal");
    expect(body.amount).toBe("41.82");
  });

  it("keeps a method's payments array, which is where confirmations live", async () => {
    // Regression, and the reason confirmations froze at zero: the allow-list
    // filtered every array as if its entries were payment methods. A method's
    // `payments` entries carry no paymentMethodId, so they were deleted -- and
    // with them the only field that says how many blocks have confirmed.
    const socksPort = await freePort();
    const upstreamPort = await freePort();
    const relayPort = await freePort();
    const txid = "0c3bc7336b19a3c5249afb78bf06f3f1e3f4f8f65dff4429b79350ded675c2bb";

    servers.push(
      createServer((_req, res) => {
        const body = JSON.stringify([
          {
            paymentMethodId: "XMR-CHAIN",
            currency: "XMR",
            destination: "8ABC",
            amount: "0.0125",
            due: "0",
            paymentMethodPaid: "0.0125",
            payments: [
              {
                id: `${txid}#0#11`,
                receivedDate: 1796377797,
                value: "0.012500358712",
                status: "Settled",
                confirmations: 4,
                destination: "8ABC",
              },
            ],
            additionalData: { invoiceSettledConfirmationThreshold: 10 },
          },
          { paymentMethodId: "BTC-CHAIN", currency: "BTC", destination: "bc1q" },
        ]);
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
        res.end(body);
      }).listen(upstreamPort),
    );
    servers.push(
      createNetServer((socket) => {
        let stage = "greet";
        socket.on("data", () => {
          if (stage === "greet") { socket.write(Buffer.from([5, 0])); stage = "req"; return; }
          if (stage !== "req") return;
          socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          const up = connect(upstreamPort, "127.0.0.1");
          up.on("connect", () => {
            socket.removeAllListeners("data");
            socket.pipe(up);
            up.pipe(socket);
          });
          stage = "done";
        });
      }).listen(socksPort),
    );

    startRelay({ ONION_URL, RELAY_TOKEN: "rel", PORT: String(relayPort), TOR_SOCKS: `127.0.0.1:${socksPort}` });
    await waitForPort(relayPort);

    const res = await get(relayPort, "/api/v1/invoices/inv-1/payment-methods", { "x-relay-token": "rel" });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as Array<Record<string, unknown>>;

    // The disallowed method is gone; the XMR method survives.
    expect(body.map((m) => m.paymentMethodId)).toEqual(["XMR-CHAIN"]);
    const payments = body[0]!.payments as Array<Record<string, unknown>>;
    // The transaction row survives, with the count and the txid intact.
    expect(payments).toHaveLength(1);
    expect(payments[0]!.confirmations).toBe(4);
    expect(String(payments[0]!.id)).toContain(txid);
  });

  it("drops Onion-Location and any header naming the onion", async () => {
    // BTCPay advertises its own onion on proxied responses. Forwarding it would
    // hand the server's identity to every caller that reaches this relay.
    const socksPort = await freePort();
    const upstreamPort = await freePort();
    const relayPort = await freePort();
    const onion = `${"c".repeat(56)}.onion`;

    servers.push(
      createServer((_req, res) => {
        res.writeHead(302, {
          location: `http://${onion}/i/inv-1`,
          "onion-location": `http://${onion}/`,
          "content-type": "text/plain",
          "x-keep": "yes",
        });
        res.end("moved");
      }).listen(upstreamPort),
    );
    servers.push(
      createNetServer((socket) => {
        let stage = "greet";
        socket.on("data", () => {
          if (stage === "greet") {
            socket.write(Buffer.from([5, 0]));
            stage = "req";
            return;
          }
          if (stage !== "req") return;
          socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          const up = connect(upstreamPort, "127.0.0.1");
          up.on("connect", () => {
            socket.removeAllListeners("data");
            socket.pipe(up);
            up.pipe(socket);
          });
          stage = "done";
        });
      }).listen(socksPort),
    );

    startRelay({ ONION_URL, RELAY_TOKEN: "rel", PORT: String(relayPort), TOR_SOCKS: `127.0.0.1:${socksPort}` });
    await waitForPort(relayPort);

    const res = await get(relayPort, "/api/v1/invoices/inv-1", { "x-relay-token": "rel" });
    expect(res.status).toBe(302);
    // The innocuous header survives; both onion-bearing ones are gone.
    expect(res.headers["x-keep"]).toBe("yes");
    expect(res.headers["onion-location"]).toBeUndefined();
    expect(res.headers.location).toBeUndefined();
  });
});
