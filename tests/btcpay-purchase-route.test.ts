import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { priceUsdCents } from "@/lib/pricing";
import path from "node:path";
import fs from "node:fs";

const { authMock } = vi.hoisted(() => ({ authMock: vi.fn() }));
vi.mock("@/auth", () => ({ auth: authMock }));

const TMP = path.join(process.cwd(), "data", "test-btcpay-route.db");

async function fresh() {
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  process.env.APP_DB_PATH = TMP;
  process.env.BASE_URL = "https://app.test";
  process.env.GATEWAY_WEBHOOK_SECRET = "gwsecret"; // gitleaks:allow
  process.env.BTCPAY_URL = "https://pay.example.test";
  process.env.BTCPAY_STORE_ID = "store-1";
  process.env.BTCPAY_RELAY_TOKEN = "relay-secret";
  process.env.BTCPAY_API_KEY = "key-1"; // gitleaks:allow
  const db = await import("@/lib/db");
  const users = await import("@/lib/users");
  const purchases = await import("@/lib/purchases");
  const route = await import("@/app/api/purchases/route");
  return { db, users, purchases, POST: route.POST };
}

/** The signed-in user for the current test, set when the account is created. */
let signedInUserId = "";

function signIn(id: string): void {
  signedInUserId = id;
}

beforeEach(() => {
  signedInUserId = "";
  authMock.mockImplementation(async () => ({ user: { id: signedInUserId } }));
});

afterEach(() => {
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  for (const k of ["APP_DB_PATH", "BASE_URL", "GATEWAY_WEBHOOK_SECRET", "BTCPAY_URL", "BTCPAY_STORE_ID", "BTCPAY_API_KEY", "BTCPAY_RELAY_TOKEN"]) {
    delete process.env[k];
  }
  vi.unstubAllGlobals();
  vi.resetModules();
});

function order(body: unknown): Request {
  return new Request("https://app.test/api/purchases", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** BTCPay answers invoice creation, then the payment-method lookup. */
function stubBtcpay(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/invoices")) {
      return new Response(JSON.stringify({ id: "inv-9", checkoutLink: "https://pay.example.test/i/inv-9" }), { status: 200 });
    }
    if (url.endsWith("/payment-methods")) {
      // The documented shape: paymentMethodId carries the "-CHAIN" suffix and
      // amount/due are decimals in coin units, not smallest units.
      return new Response(
        JSON.stringify([
          {
            paymentMethodId: "XMR-CHAIN",
            currency: "XMR",
            destination: "4AdUndXmrAddress",
            amount: "8.0",
            due: "8.0",
            rate: "9.195",
          },
        ]),
        { status: 200 },
      );
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("POST /api/purchases with XMR", () => {
  it("creates the invoice and returns the address with the exact amount", async () => {
    const m = await fresh();
    signIn(await m.users.createUser("x@example.com", "password123"));
    const fetchMock = stubBtcpay();

    const res = await m.POST(order({ hours: 12, coin: "xmr" }));
    const body = (await res.json()) as {
      purchaseId: string;
      addressIn: string;
      coinAmount: number;
      amountUsdCents: number;
    };

    expect(res.status).toBe(200);
    expect(body.addressIn).toBe("4AdUndXmrAddress");
    expect(body.amountUsdCents).toBe(priceUsdCents(12));
    // "8.0" is 8 XMR. The old code divided by 1e12 and returned 8e-12.
    expect(body.coinAmount).toBe(8);

    // The invoice id is stored so a lost webhook can be reconciled.
    const stored = await m.purchases.getPurchase(body.purchaseId);
    expect(stored?.gateway_ref).toBe("inv-9");
    expect(stored?.address_in).toBe("4AdUndXmrAddress");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("refuses a coin the shop does not offer, even with its wallet configured", async () => {
    // The picker hides it; the API must refuse it. Hiding alone is a rendering
    // choice, and an authenticated caller can post any coin id directly.
    const m = await fresh();
    signIn(await m.users.createUser("off1@example.com", "password123"));
    process.env.CRYPTAPI_WALLETS_BTC = "bc1qexample"; // gitleaks:allow
    process.env.OFFERED_COINS = "xmr";
    try {
      const res = await m.POST(order({ hours: 12, coin: "btc" }));
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("coin not supported");
    } finally {
      delete process.env.OFFERED_COINS;
      delete process.env.CRYPTAPI_WALLETS_BTC;
    }
  });

  it("lists only offered coins from GET", async () => {
    const m = await fresh();
    // GET requires a session, like POST.
    signIn(await m.users.createUser("off2@example.com", "password123"));
    process.env.CRYPTAPI_WALLETS_BTC = "bc1qexample"; // gitleaks:allow
    process.env.OFFERED_COINS = "xmr";
    const { GET } = await import("@/app/api/purchases/route");
    const res = await GET();
    const body = (await res.json()) as { coins: string[] };
    // btc has a wallet but is not offered; xmr is offered and configured.
    expect(body.coins).not.toContain("btc");
    expect(body.coins).toEqual(["xmr"]);
    delete process.env.CRYPTAPI_WALLETS_BTC;
    delete process.env.OFFERED_COINS;
  });

  it("returns 502 when BTCPay reports an amount of zero", async () => {
    const m = await fresh();
    signIn(await m.users.createUser("x6@example.com", "password123"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        if (String(input).endsWith("/invoices")) {
          return new Response(JSON.stringify({ id: "inv-9", checkoutLink: "https://pay.example.test/i/inv-9" }), { status: 200 });
        }
        return new Response(
          JSON.stringify([{ paymentMethodId: "XMR-CHAIN", currency: "XMR", destination: "4Ad", amount: "0", due: "0" }]),
          { status: 200 },
        );
      }),
    );

    const res = await m.POST(order({ hours: 12, coin: "xmr" }));
    expect(res.status).toBe(502);
  });

  it("refuses XMR when the BTCPay rail is not configured", async () => {
    const m = await fresh();
    signIn(await m.users.createUser("x2@example.com", "password123"));
    delete process.env.BTCPAY_API_KEY;

    const res = await m.POST(order({ hours: 12, coin: "xmr" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("coin not supported");
  });

  it("returns 502 rather than a broken address when BTCPay has no XMR method", async () => {
    const m = await fresh();
    signIn(await m.users.createUser("x3@example.com", "password123"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        if (String(input).endsWith("/invoices")) {
          return new Response(JSON.stringify({ id: "inv-9", checkoutLink: "https://pay.example.test/i/inv-9" }), { status: 200 });
        }
        return new Response(JSON.stringify([]), { status: 200 });
      }),
    );

    const res = await m.POST(order({ hours: 12, coin: "xmr" }));
    expect(res.status).toBe(502);
  });
});

describe("GET /api/purchases/[id] reports the payment stage", () => {
  /** Stub BTCPay: the invoice status plus the XMR method that carries progress. */
  function stubBtcpay(status: string, method: Record<string, unknown> | null): string[] {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        calls.push(url);
        if (url.includes("/payment-methods")) {
          return new Response(JSON.stringify(method ? [method] : []), { status: 200 });
        }
        return new Response(JSON.stringify({ status, amount: "41.82", paidAmount: "0" }), { status: 200 });
      }),
    );
    return calls;
  }

  async function seedPendingXmr(m: Awaited<ReturnType<typeof fresh>>) {
    const uid = await m.users.createUser("stage@example.com", "password123");
    signIn(uid);
    const p = await m.purchases.createPurchase(uid, 12, "xmr", "nonce-stage");
    await m.purchases.attachCharge(p.id, "8ABC", "inv-stage");
    return p.id;
  }

  it("says confirmed once our own record is final, without asking BTCPay", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("final@example.com", "password123");
    signIn(uid);
    const p = await m.purchases.createPurchase(uid, 12, "xmr", "n");
    await m.purchases.attachCharge(p.id, "8ABC", "inv-final");
    await (await m.db.getDb()).run("UPDATE purchases SET status = 'confirmed' WHERE id = ?", p.id);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200 })));

    const { GET } = await import("@/app/api/purchases/[id]/route");
    const res = await GET(new Request(`https://app.test/api/purchases/${p.id}`), {
      params: Promise.resolve({ id: p.id }),
    });
    const body = (await res.json()) as { status: string; progress: { stage: string; headline: string } };
    expect(body.status).toBe("confirmed");
    expect(body.progress.stage).toBe("credited");
    expect(body.progress.headline).toBe("Payment confirmed, time credited");
  });

  it("reports confirmations while the invoice is still open", async () => {
    const m = await fresh();
    const id = await seedPendingXmr(m);
    stubBtcpay("Processing", {
      paymentMethodId: "XMR-CHAIN",
      currency: "XMR",
      destination: "8ABC",
      amount: "0.12",
      due: "0",
      paymentMethodPaid: "0.12",
      payments: [{ confirmations: 4 }],
      additionalData: { invoiceSettledConfirmationThreshold: 10 },
    });

    const { GET } = await import("@/app/api/purchases/[id]/route");
    const res = await GET(new Request(`https://app.test/api/purchases/${id}`), { params: Promise.resolve({ id }) });
    const body = (await res.json()) as { progress: { stage: string; headline: string; confirmations?: unknown } };
    expect(body.progress.stage).toBe("confirming");
    expect(body.progress.headline).toBe("Payment received, 4 of 10 confirmations");
    expect(body.progress.confirmations).toEqual({ seen: 4, required: 10 });
  });

  it("fills the confirmation count from the chain when BTCPay reports none", async () => {
    // BTCPay stores the count and never sends it. The route must reach the
    // explorer, using the txid it resolved from our own invoice.
    const m = await fresh();
    const id = await seedPendingXmr(m);
    const txid = "501b3b0a50498ecccb0a1521016fcc2c8fc55b86053cd07bdeeba31b90b3fb4f";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("xmrchain.net")) {
          return new Response(
            JSON.stringify({ data: { confirmations: 4, current_height: 3820573, block_height: 3820559 }, status: "success" }),
            { status: 200 },
          );
        }
        if (url.includes("/payment-methods")) {
          return new Response(
            JSON.stringify([{
              paymentMethodId: "XMR-CHAIN", currency: "XMR", destination: "8ABC",
              amount: "0.12", due: "0", paymentMethodPaid: "0.12",
              payments: [{ id: `${txid}#0#11`, value: "0.12", status: "Processing" }],
              additionalData: { invoiceSettledConfirmationThreshold: 10 },
            }]),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ status: "Processing", amount: "41.82", paidAmount: "0" }), { status: 200 });
      }),
    );

    const { GET } = await import("@/app/api/purchases/[id]/route");
    const res = await GET(new Request(`https://app.test/api/purchases/${id}`), { params: Promise.resolve({ id }) });
    const body = (await res.json()) as {
      progress: { confirmations?: { seen: number; required: number }; confirmationsFrom?: string; transactionId?: string };
    };
    expect(body.progress.confirmations).toEqual({ seen: 4, required: 10 });
    // The panel must be able to say the number is the network's, not BTCPay's.
    expect(body.progress.confirmationsFrom).toBe("network");
    expect(body.progress.transactionId).toBe(txid);
  });

  it("does not call the explorer when BTCPay already reported a count", async () => {
    const m = await fresh();
    const id = await seedPendingXmr(m);
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        seen.push(url);
        if (url.includes("xmrchain.net")) return new Response("{}", { status: 500 });
        if (url.includes("/payment-methods")) {
          return new Response(
            JSON.stringify([{
              paymentMethodId: "XMR-CHAIN", currency: "XMR", destination: "8ABC",
              amount: "0.12", due: "0", paymentMethodPaid: "0.12",
              payments: [{ id: "a".repeat(64), confirmations: 6 }],
              additionalData: { invoiceSettledConfirmationThreshold: 10 },
            }]),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ status: "Processing", amount: "41.82", paidAmount: "0" }), { status: 200 });
      }),
    );

    const { GET } = await import("@/app/api/purchases/[id]/route");
    const res = await GET(new Request(`https://app.test/api/purchases/${id}`), { params: Promise.resolve({ id }) });
    const body = (await res.json()) as { progress: { confirmations?: { seen: number } } };
    expect(body.progress.confirmations?.seen).toBe(6);
    expect(seen.some((u) => u.includes("xmr"))).toBe(false);
  });

  it("still reports a stage when BTCPay is unreachable", async () => {
    // A dead relay must not blank the screen: the customer needs to keep seeing
    // that we are waiting, not an error where the progress was.
    const m = await fresh();
    const id = await seedPendingXmr(m);
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("relay down");
    }));

    const { GET } = await import("@/app/api/purchases/[id]/route");
    const res = await GET(new Request(`https://app.test/api/purchases/${id}`), { params: Promise.resolve({ id }) });
    const body = (await res.json()) as { status: string; progress: { stage: string } };
    expect(res.status).toBe(200);
    expect(body.status).toBe("pending");
    expect(body.progress.stage).toBe("awaiting-payment");
  });
});
