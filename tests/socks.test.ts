import { describe, it, expect, afterEach } from "vitest";
import { createServer as createTcpServer, connect as tcpConnect, type Server } from "node:net";

/**
 * Tests the Worker relay's SOCKS5 client and HTTP framing in Node, with no
 * workerd. `socks.ts` takes `connect` as an argument precisely so this works:
 * the test hands it a stream over a real local TCP SOCKS server.
 *
 * These cover the two defects the subprocess harness found, plus the socks5h
 * property: the target hostname must reach the proxy unresolved.
 */

import { proxyRequest, type ConnectFn } from "../workers/btcpay-relay/src/socks";

interface Tracked {
  server: Server;
  sockets: import("node:net").Socket[];
}

const servers: Tracked[] = [];

function track(server: Server): Tracked {
  const sockets: import("node:net").Socket[] = [];
  server.on("connection", (socket) => sockets.push(socket));
  const entry = { server, sockets };
  servers.push(entry);
  return entry;
}

afterEach(async () => {
  // Track and destroy sockets: `close` alone waits for the relay's tunnel,
  // which a test may legitimately leave open.
  for (const { server, sockets } of servers.splice(0)) {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

/** A `connect` that wraps a Node socket in the Web Streams shape workerd gives. */
function connectOverLocal(port: number): ConnectFn {
  return ({ hostname, port: p }) => {
    // The Worker's connect() only takes a host and port; the test honours both.
    void hostname;
    const socket = tcpConnect({ host: "127.0.0.1", port: p ?? port });
    return {
      opened: new Promise((resolve, reject) => {
        socket.once("connect", () => resolve(undefined));
        socket.once("error", reject);
      }),
      readable: new ReadableStream<Uint8Array>({
        start(controller) {
          socket.on("data", (chunk: Buffer) => {
            const copy = new Uint8Array(chunk.length);
            copy.set(chunk);
            controller.enqueue(copy);
          });
          socket.on("end", () => controller.close());
          socket.on("error", (e) => controller.error(e));
        },
      }),
      writable: new WritableStream<Uint8Array>({
        write(chunk) {
          socket.write(Buffer.from(chunk));
        },
        close() {
          socket.end();
        },
      }),
      close() {
        socket.destroy();
      },
    };
  };
}

interface FakeTor {
  port: number;
  sawHost: () => string;
}

/**
 * A SOCKS5 server that records the requested hostname and then acts as the
 * target: it answers any HTTP/1.1 request with whatever `respond` returns.
 */
async function startFakeTor(respond: (req: string) => string): Promise<FakeTor> {
  let sawHost = "";
  const server = createTcpServer((socket) => {
    let buf = Buffer.alloc(0);
    let stage = "greeting";
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greeting") {
        if (buf.length < 3) return;
        buf = buf.subarray(3);
        socket.write(Buffer.from([5, 0]));
        stage = "connect";
      }
      if (stage === "connect") {
        if (buf.length < 5) return;
        const atyp = buf[3] ?? 0;
        const len = buf[4] ?? 0;
        const need = 5 + (atyp === 3 ? len : atyp === 1 ? 4 : 16) + 2;
        if (buf.length < need) return;
        sawHost = atyp === 3 ? buf.subarray(5, 5 + len).toString() : [...buf.subarray(4, 4)] .join(".");
        const surplus = buf.subarray(need);
        buf = Buffer.alloc(0);
        stage = "http";
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
        let httpBuffer = surplus.toString("latin1");
        let answered = false;
        const finish = () => {
          if (answered) return;
          const end = httpBuffer.indexOf("\r\n\r\n");
          if (end === -1) return;
          const headers = httpBuffer.slice(0, end);
          const declared = /content-length:\s*(\d+)/i.exec(headers);
          const bodyStart = end + 4;
          const bodyLen = declared ? Number(declared[1]) : 0;
          if (httpBuffer.length - bodyStart < bodyLen) return;
          answered = true;
          const reqBody = httpBuffer.slice(bodyStart, bodyStart + bodyLen);
          socket.write(respond(headers + "\r\n\r\n" + reqBody));
          socket.end();
        };
        finish();
        socket.on("data", (c: Buffer) => {
          httpBuffer += c.toString("latin1");
          finish();
        });
      }
    };
    socket.on("data", onData);
  });
  const tracked = track(server);
  await new Promise<void>((r) => tracked.server.listen(0, "127.0.0.1", () => r()));
  const addr = tracked.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { port, sawHost: () => sawHost };
}

function httpResponse(status: number, body: string, extra: Record<string, string> = {}): string {
  const headers = {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(body)),
    ...extra,
  };
  const lines = Object.entries(headers).map(([k, v]) => `${k}: ${v}`);
  return `HTTP/1.1 ${status} ${status === 201 ? "Created" : "OK"}\r\n${lines.join("\r\n")}\r\n\r\n${body}`;
}

function requestArgs(port: number, over: Partial<Parameters<typeof proxyRequest>[0]> = {}) {
  return {
    request: new Request("http://relay.test/api/v1/stores/store-1/invoices?trace=1", {
      method: "POST",
      headers: { authorization: "token btcpay-key", "content-type": "application/json", "x-relay-token": "relay" },
      body: JSON.stringify({ amount: "41.82" }),
    }),
    connect: connectOverLocal(port),
    socksHost: "127.0.0.1",
    socksPort: port,
    targetHost: "qvzl5ao2fwxfzh2s2izwdq7esm3n6uzuvk6gpumebqwfxkkbun4mvyqd.onion",
    targetPort: 80,
    path: "/api/v1/stores/store-1/invoices?trace=1",
    ...over,
  };
}

describe("SOCKS5 tunnel", () => {
  it("hands the onion hostname to the proxy unresolved", async () => {
    const tor = await startFakeTor(() => httpResponse(200, "{}"));
    await proxyRequest(requestArgs(tor.port));
    expect(tor.sawHost()).toBe("qvzl5ao2fwxfzh2s2izwdq7esm3n6uzuvk6gpumebqwfxkkbun4mvyqd.onion");
  });

  it("forwards the request line, Authorization, and body", async () => {
    let seen = "";
    const tor = await startFakeTor((req) => {
      seen = req;
      return httpResponse(201, JSON.stringify({ ok: true }));
    });
    const res = await proxyRequest(requestArgs(tor.port));
    expect(res.status).toBe(201);
    expect(seen).toContain("POST /api/v1/stores/store-1/invoices?trace=1 HTTP/1.1");
    expect(seen.toLowerCase()).toContain("authorization: token btcpay-key");
    expect(seen).toContain('"amount":"41.82"');
  });

  it("strips hop-by-hop headers so the next hop sees one framing", async () => {
    // Regression: forwarding `transfer-encoding` alongside a body made the
    // upstream answer 400 with no body. The caller must actually send these
    // for the test to mean anything.
    let seen = "";
    const tor = await startFakeTor((req) => {
      seen = req;
      return httpResponse(200, "{}");
    });
    await proxyRequest(
      requestArgs(tor.port, {
        request: new Request("http://relay.test/api/v1/x", {
          method: "POST",
          headers: {
            authorization: "token k",
            connection: "keep-alive",
            "keep-alive": "timeout=5",
            "transfer-encoding": "chunked",
            "proxy-authorization": "Basic abc",
          },
          body: "hi",
        }),
      }),
    );
    expect(seen.toLowerCase()).not.toContain("transfer-encoding");
    expect(seen.toLowerCase()).not.toContain("keep-alive");
    expect(seen.toLowerCase()).toContain("connection: close");
  });

  it("returns a body with a declared length without waiting for a close", async () => {
    // Regression: an unframed body hung the caller until the tunnel ended.
    const big = "x".repeat(200_000);
    const tor = await startFakeTor(() => httpResponse(201, JSON.stringify({ pad: big })));
    const started = Date.now();
    const res = await proxyRequest(requestArgs(tor.port));
    const text = await res.text();
    expect(res.status).toBe(201);
    expect((JSON.parse(text) as { pad: string }).pad.length).toBe(200_000);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("streams a chunked body to the end", async () => {
    const tor = await startFakeTor(
      () =>
        "HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ntransfer-encoding: chunked\r\n\r\n" +
        "5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n",
    );
    const res = await proxyRequest(requestArgs(tor.port));
    expect(await res.text()).toBe("hello world");
  });
});

describe("failure paths", () => {
  it("answers 502 with the reason when the proxy refuses the connect", async () => {
    // Buffer like a real proxy: greeting, then CONNECT, replying once per stage.
    const server = createTcpServer((socket) => {
      let buf = Buffer.alloc(0);
      let stage = "greeting";
      socket.on("data", function onData(chunk: Buffer) {
        buf = Buffer.concat([buf, chunk]);
        if (stage === "greeting") {
          if (buf.length < 3) return;
          buf = buf.subarray(3);
          socket.write(Buffer.from([5, 0]));
          stage = "connect";
        }
        if (stage === "connect") {
          if (buf.length < 5) return;
          const len = buf[4] ?? 0;
          if (buf.length < 5 + len + 2) return;
          stage = "done";
          socket.removeListener("data", onData);
          socket.write(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]));
        }
      });
    });
    const tracked = track(server);
    await new Promise<void>((r) => tracked.server.listen(0, "127.0.0.1", () => r()));
    const addr = tracked.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const res = await proxyRequest(requestArgs(port));
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("connect refused");
  });

  it("answers 502 when the proxy is unreachable", async () => {
    const res = await proxyRequest(requestArgs(1, { socksPort: 1 }));
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("relay could not reach Tor");
  });

  it("rejects a malformed status line", async () => {
    const tor = await startFakeTor(() => "NOT-HTTP\r\n\r\n");
    const res = await proxyRequest(requestArgs(tor.port));
    expect(res.status).toBe(502);
  });
});
