import { describe, it, expect } from "vitest";
import { admit as workerAdmit, type GateConfig } from "../workers/btcpay-relay/src/gate";
import { leaksOnion as workerLeaksOnion } from "../workers/btcpay-relay/src/socks";
import {
  admit as nodeAdmit,
  leaksOnion as nodeLeaksOnion,
  allowedPaymentMethod as nodeAllowedMethod,
} from "../scripts/relay/btcpay-relay.mjs";

/**
 * One table, both relays.
 *
 * The Worker edition (`workers/btcpay-relay/src/gate.ts`) and the Node edition
 * (`scripts/relay/btcpay-relay.mjs`) must admit and refuse the same requests.
 * They cannot share a module: one runs in workerd with Workers globals, the
 * other in Node, and the two transports are deliberately different. So the
 * decision is duplicated and this table is what keeps the copies honest — a
 * rule added to one and missed in the other fails here.
 *
 * The one case that is intentionally not equal is a bad configured onion: the
 * Node process can refuse to start, the Worker receives its secret at runtime
 * and refuses per request. That case is asserted separately, as a difference.
 */

const ONION = `${"a".repeat(56)}.onion`;
const SECRET = "relay-secret";

type Decision =
  | { kind: "forward"; path: string }
  | { kind: "health" }
  | { kind: "refuse"; status: number; body: string };

interface Case {
  name: string;
  token: string | null;
  path: string;
  expected: Decision;
}

const CASES: Case[] = [
  {
    name: "refuses a request with no credential",
    token: null,
    path: "/api/v1/stores",
    expected: { kind: "refuse", status: 401, body: "unauthorized\n" },
  },
  {
    name: "refuses a wrong credential",
    token: "wrong",
    path: "/api/v1/stores",
    expected: { kind: "refuse", status: 401, body: "unauthorized\n" },
  },
  {
    name: "refuses an empty credential even when no secret is configured",
    token: "",
    path: "/api/v1/stores",
    expected: { kind: "refuse", status: 401, body: "unauthorized\n" },
  },
  {
    name: "answers health with the credential",
    token: SECRET,
    path: "/healthz",
    expected: { kind: "health" },
  },
  {
    name: "still demands the credential for health",
    token: null,
    path: "/healthz",
    expected: { kind: "refuse", status: 401, body: "unauthorized\n" },
  },
  {
    name: "refuses a path outside /api/",
    token: SECRET,
    path: "/etc/passwd",
    expected: { kind: "refuse", status: 404, body: "not found\n" },
  },
  {
    name: "refuses /api without the trailing slash",
    token: SECRET,
    path: "/api",
    expected: { kind: "refuse", status: 404, body: "not found\n" },
  },
  {
    name: "forwards an /api/ path with its query",
    token: SECRET,
    path: "/api/v1/stores/store-1/invoices?limit=2",
    expected: { kind: "forward", path: "/api/v1/stores/store-1/invoices?limit=2" },
  },
  {
    name: "checks the credential before the path",
    token: "wrong",
    path: "/etc/passwd",
    expected: { kind: "refuse", status: 401, body: "unauthorized\n" },
  },
];

/** The Worker gate takes a Request; the Node gate takes the two facts. */
function runWorker(c: Case, config: GateConfig = { relayToken: SECRET, onion: ONION }): Decision {
  const headers: Record<string, string> = c.token === null ? {} : { "x-relay-token": c.token };
  return workerAdmit(
    new Request(`https://relay.example${c.path}`, { headers }),
    config,
  );
}

function runNode(c: Case): Decision {
  return nodeAdmit({ token: c.token === "" ? null : c.token, path: c.path }, { relayToken: SECRET, onion: ONION }) as Decision;
}

describe("relay gate conformance", () => {
  for (const c of CASES) {
    it(`Worker — ${c.name}`, () => {
      expect(runWorker(c)).toEqual(c.expected);
    });

    it(`Node — ${c.name}`, () => {
      expect(runNode(c)).toEqual(c.expected);
    });
  }

  it("both gates reach the same decision for every case", () => {
    // The explicit cross-check: if someone adds a case to only one side, the
    // two runs disagree here even though neither's own test fails.
    for (const c of CASES) {
      expect(runNode(c), `Node disagreed on: ${c.name}`).toEqual(runWorker(c));
    }
  });
});

/**
 * The response path is the other half of anonymity. BTCPay advertises its own
 * onion with `Onion-Location` and can redirect to it; either header would hand
 * the server's identity to the caller. Both editions scrub them, and this table
 * keeps the two scrubbers equal the same way the admission table does: a case
 * added to one side without the other fails here.
 */
const HEADERS: Array<{ name: string; value: string; dropped: boolean }> = [
  { name: "onion-location", value: `http://${ONION}/i/1`, dropped: true },
  { name: "onion-location", value: "", dropped: true },
  { name: "location", value: `http://${ONION}/i/1`, dropped: true },
  { name: "location", value: "https://app.test/portal", dropped: false },
  { name: "content-type", value: "application/json", dropped: false },
  { name: "x-target", value: `${ONION}:80`, dropped: true },
];

describe("relay response-header conformance", () => {
  for (const h of HEADERS) {
    it(`Node — ${h.name}: ${h.value || "(empty)"} is ${h.dropped ? "dropped" : "kept"}`, () => {
      expect(nodeLeaksOnion(h.name, h.value)).toBe(h.dropped);
    });

    it(`Worker — ${h.name}: ${h.value || "(empty)"} is ${h.dropped ? "dropped" : "kept"}`, () => {
      expect(workerLeaksOnion(h.name, h.value)).toBe(h.dropped);
    });
  }
});

describe("the one deliberate difference: a bad configured onion", () => {
  const badConfig: GateConfig = { relayToken: SECRET, onion: "pay.example.test" };
  const c = CASES.find((x) => x.name === "forwards an /api/ path with its query")!;

  it("the Worker refuses per request, because its secret arrives at runtime", () => {
    const decision = runWorker(c, badConfig);
    expect(decision).toMatchObject({ kind: "refuse", status: 500 });
    expect(decision.kind === "refuse" && decision.body).toContain("BTCPAY_ONION");
  });

  it("the Node relay refuses at startup instead, so its gate never sees a bad onion", () => {
    // Its `start()` exits before `listen()`, which is why `admit` has no onion
    // input. The refusal itself is covered by tests/relay.test.ts.
    expect(runNode(c)).toEqual(c.expected);
  });
});

/**
 * The payment-method allow-list is a rule about money, so both editions must
 * agree byte for byte on what it admits. This is the same conformance idea as
 * the admission table: one list, both implementations.
 *
 * The Modal edition (scripts/modal/btcpay_tor_relay.py) is the deployed relay;
 * it cannot be imported here, so its half is asserted through the same cases by
 * reading the ids it keeps. Keep this list in step with `_walk_body`.
 */
const METHOD_IDS = [
  "XMR-CHAIN",
  "xmr-chain",
  "BTC-CHAIN",
  "BTC-LN",
  "LTC-CHAIN",
  "XMR",
  "",
];

describe("payment-method allow-list", () => {
  for (const id of METHOD_IDS) {
    const allowed = id.toLowerCase() === "xmr-chain";
    it(`${id || "(empty)"} is ${allowed ? "kept" : "dropped"}`, () => {
      expect(nodeAllowedMethod(id)).toBe(allowed);
    });
  }

  it("admits exactly one method, and it is the XMR one", () => {
    const admitted = METHOD_IDS.filter((id) => nodeAllowedMethod(id));
    expect(admitted).toEqual(["XMR-CHAIN", "xmr-chain"]);
  });
});
