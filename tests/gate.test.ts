import { describe, expect, it } from "vitest";
import { admit, type GateConfig } from "../workers/btcpay-relay/src/gate";

/**
 * The relay's admission rules, exercised through the gate interface alone.
 * No socket is opened and `cloudflare:sockets` is never imported: these tests
 * run in Node, where a request is just its token and its URL.
 */

const ONION = "a".repeat(56) + ".onion";

function config(overrides: Partial<GateConfig> = {}): GateConfig {
  return { relayToken: "relay-secret", onion: ONION, ...overrides };
}

function request(path: string, token?: string): Request {
  return new Request(`https://relay.example${path}`, {
    headers: token === undefined ? {} : { "x-relay-token": token },
  });
}

describe("relay credential", () => {
  it("refuses a request with no token", () => {
    expect(admit(request("/api/v1/stores"), config())).toEqual({
      kind: "refuse",
      status: 401,
      body: "unauthorized\n",
    });
  });

  it("refuses a wrong token", () => {
    expect(admit(request("/api/v1/stores", "wrong"), config())).toEqual({
      kind: "refuse",
      status: 401,
      body: "unauthorized\n",
    });
  });

  it("refuses an empty token even when no secret is configured", () => {
    // An unset secret must fail closed rather than match an empty header.
    expect(admit(request("/api/v1/stores", ""), config({ relayToken: "" }))).toEqual({
      kind: "refuse",
      status: 401,
      body: "unauthorized\n",
    });
  });
});

describe("health probe", () => {
  it("answers health with a valid token", () => {
    expect(admit(request("/healthz", "relay-secret"), config())).toEqual({ kind: "health" });
  });

  it("still demands the token for health", () => {
    expect(admit(request("/healthz"), config())).toMatchObject({ kind: "refuse", status: 401 });
  });

  it("does not need a valid onion to answer health", () => {
    expect(admit(request("/healthz", "relay-secret"), config({ onion: "pay.example.test" }))).toEqual({
      kind: "health",
    });
  });
});

describe("path admission", () => {
  it("refuses a path outside /api/", () => {
    expect(admit(request("/etc/passwd", "relay-secret"), config())).toEqual({
      kind: "refuse",
      status: 404,
      body: "not found\n",
    });
  });

  it("refuses /api without the trailing slash", () => {
    expect(admit(request("/api", "relay-secret"), config())).toMatchObject({ kind: "refuse", status: 404 });
  });

  it("forwards an /api/ path with its query", () => {
    expect(admit(request("/api/v1/stores/store-1/invoices?limit=2", "relay-secret"), config())).toEqual({
      kind: "forward",
      path: "/api/v1/stores/store-1/invoices?limit=2",
    });
  });
});

describe("decision shape", () => {
  it("lets only a forward decision carry a path to tunnel", () => {
    // The transport call is reachable only through `kind: "forward"`, so a
    // refusal has nothing to hand it.
    const refusals = [
      admit(request("/api/v1/stores"), config()),
      admit(request("/api/v1/stores", "wrong"), config()),
      admit(request("/nope", "relay-secret"), config()),
      admit(request("/api/v1/stores", "relay-secret"), config({ onion: "pay.example.test" })),
    ];
    for (const decision of refusals) {
      expect(decision).not.toHaveProperty("path");
    }
    expect(admit(request("/api/v1/stores", "relay-secret"), config())).toHaveProperty("path");
  });
});

describe("precedence", () => {
  it("checks the credential before the path", () => {
    // A wrong token learns nothing about which paths this relay serves.
    expect(admit(request("/etc/passwd", "wrong"), config())).toMatchObject({ kind: "refuse", status: 401 });
  });

  it("checks the path before the configured target", () => {
    // A non-onion target must not turn every unknown path into a 500.
    expect(admit(request("/etc/passwd", "relay-secret"), config({ onion: "pay.example.test" }))).toEqual({
      kind: "refuse",
      status: 404,
      body: "not found\n",
    });
  });
});

describe("configured target", () => {
  it("refuses a target that is not an onion", () => {
    const decision = admit(request("/api/v1/stores", "relay-secret"), config({ onion: "pay.example.test" }));
    expect(decision).toMatchObject({ kind: "refuse", status: 500 });
    expect(decision.kind === "refuse" && decision.body).toContain("BTCPAY_ONION");
  });

  it("refuses an onion name of the wrong length", () => {
    expect(admit(request("/api/v1/stores", "relay-secret"), config({ onion: "abc.onion" }))).toMatchObject({
      kind: "refuse",
      status: 500,
    });
  });

  it("refuses an uppercase onion name", () => {
    expect(admit(request("/api/v1/stores", "relay-secret"), config({ onion: "A".repeat(56) + ".onion" }))).toMatchObject(
      { kind: "refuse", status: 500 },
    );
  });
});
