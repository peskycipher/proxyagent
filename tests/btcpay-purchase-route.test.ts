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
  for (const k of ["APP_DB_PATH", "BASE_URL", "GATEWAY_WEBHOOK_SECRET", "BTCPAY_URL", "BTCPAY_STORE_ID", "BTCPAY_API_KEY"]) {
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
      return new Response(
        JSON.stringify([{ paymentMethod: "XMR", destination: "4AdUndXmrAddress", amount: "8000000000000", amountUnit: "Satoshi" }]),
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
    expect(body.coinAmount).toBeCloseTo(8, 12); // 8 XMR, in piconero from BTCPay

    // The invoice id is stored so a lost webhook can be reconciled.
    const stored = await m.purchases.getPurchase(body.purchaseId);
    expect(stored?.gateway_ref).toBe("inv-9");
    expect(stored?.address_in).toBe("4AdUndXmrAddress");
    expect(fetchMock).toHaveBeenCalledTimes(2);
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
