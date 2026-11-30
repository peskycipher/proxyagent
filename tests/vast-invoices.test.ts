import { describe, it, expect, afterEach, vi } from "vitest";
import process from "node:process";

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.VAST_API_KEY;
});

function stubFetch(responses: Array<unknown>): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn();
  for (const body of responses) fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("vast deposit reconciliation (read-only /api/v1/invoices)", () => {
  it("fetches the crypto service rows for the window and reports totals", async () => {
    process.env.VAST_API_KEY = "k";
    const fetchMock = stubFetch([
      {
        success: true,
        count: 2,
        total: 2,
        next_token: null,
        results: [
          {
            start: 1761980044,
            paid_on: 1761980301,
            type: "credit",
            source: "crypto.com",
            description: "Manual Billing from crypto.com pay",
            amount: -150,
            metadata: { invoice_id: 2189387, service: "crypto.com" },
            items: [],
          },
          {
            start: 1761000000,
            type: "credit",
            source: "bitpay",
            description: "Bitpay deposit",
            amount: "-50",
            metadata: { invoice_id: 2181000, service: "bitpay" },
            items: [],
          },
        ],
      },
    ]);
    const { reconcileDeposits } = await import("@/lib/gpu/invoices");
    const report = await reconcileDeposits(1760000000);
    expect(report.rows).toHaveLength(2);
    expect(report.rows[0].service).toBe("crypto.com");
    expect(report.rows[0].amountUsd).toBe(-150);
    // newest first (b.when - a.when ordering)
    expect(report.rows[0].when).toBe(1761980044);
    // string amounts are parsed too
    expect(report.rows[1].amountUsd).toBe(-50);
    expect(report.totalUsd).toBe(-200);
    expect(report.byService["crypto.com"]).toEqual({ count: 1, totalUsd: -150 });
    expect(report.byService["bitpay"]).toEqual({ count: 1, totalUsd: -50 });

    const call = String(fetchMock.mock.calls[0][0]);
    expect(call).toContain("https://console.vast.ai/api/v1/invoices");
    expect(call).toContain("select_filters=");
    // the when filter is required (a missing range rejects the call) and
    // includes the crypto services
    const filters = JSON.parse(decodeURIComponent(new URL(call).searchParams.get("select_filters") ?? ""));
    expect(filters.when.gte).toBe(1760000000);
    expect(filters.service.in).toEqual(["bitpay", "coinbase", "crypto.com"]);
  });

  it("follows next_token pagination", async () => {
    process.env.VAST_API_KEY = "k";
    const fetchMock = stubFetch([
      { success: true, next_token: "p2", results: [{ when: 5, amount: -10, metadata: { service: "bitpay" } }] },
      { success: true, next_token: null, results: [{ when: 6, amount: -20, metadata: { service: "coinbase" } }] },
    ]);
    const { listCryptoInvoiceRows } = await import("@/lib/gpu/invoices");
    const rows = await listCryptoInvoiceRows(1);
    expect(rows).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // second call passes the token through
    expect(String(fetchMock.mock.calls[1][0])).toContain("after_token=p2");
  });

  it("rejects a success:false body (missing/invalid when range, bad filters)", async () => {
    process.env.VAST_API_KEY = "k";
    stubFetch([{ success: false }]);
    const { listCryptoInvoiceRows } = await import("@/lib/gpu/invoices");
    await expect(listCryptoInvoiceRows(1)).rejects.toThrow("rejected filters");
  });

  it("surfaces non-2xx vast errors verbatim (bounded)", async () => {
    process.env.VAST_API_KEY = "k";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("too frequent", { status: 429 })));
    const { listCryptoInvoiceRows } = await import("@/lib/gpu/invoices");
    await expect(listCryptoInvoiceRows(1)).rejects.toThrow("vast invoices: 429");
  });

  it("requires VAST_API_KEY (read-only module still rides the platform account)", async () => {
    const { listCryptoInvoiceRows } = await import("@/lib/gpu/invoices");
    await expect(listCryptoInvoiceRows(1)).rejects.toThrow("VAST_API_KEY not configured");
  });

  it("a window with no crypto rows yields an empty report with null total", async () => {
    process.env.VAST_API_KEY = "k";
    stubFetch([{ success: true, next_token: null, results: [] }]);
    const { reconcileDeposits } = await import("@/lib/gpu/invoices");
    const report = await reconcileDeposits(1760000000);
    expect(report.rows).toEqual([]);
    expect(report.totalUsd).toBeNull();
    expect(report.byService).toEqual({});
  });
});