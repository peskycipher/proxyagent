import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/**
 * The per-GPU rate source (slice 03): the ONE selector behind the portal
 * quote, the My-GPU quote and the purchase charge. Real provision module,
 * global fetch stubbed to answer vast's /bundles/ search — no network.
 *
 * What matters for the slice: the rate is the SELECTED offer's dph_total ×
 * 1.2 (not the minimum across offers, not scaled by GPU count), and a
 * failed search / unpriced market is null — the caller's "Price
 * unavailable", never a catalog estimate.
 */

// The provision module holds a per-isolate offers cache; each test re-imports
// the module (resetModules) so every test does its own search against its
// own stub.
async function fresh() {
  const provision = await import("@/lib/gpu/provision");
  const catalog = await import("@/lib/gpu/catalog");
  return {
    selectedOfferRateCents: provision.selectedOfferRateCents,
    selectLiveOffer: provision.selectLiveOffer,
    SELL_MARKUP: catalog.SELL_MARKUP,
  };
}

function bundlesOf(offers: Array<Record<string, unknown>>): Response {
  return new Response(JSON.stringify({ offers }), { status: 200 });
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.VAST_API_KEY;
});

describe("selectedOfferRateCents (the shared live rate source)", () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.VAST_API_KEY = "test-key";
  });

  it("prices the SELECTED offer (reliability desc, dph_total asc, id asc) × the margin", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        bundlesOf([
          { id: 10, rentable: 1, reliability2: 0.9, dph_total: 1.0 },
          { id: 20, rentable: 1, reliability2: 0.99, dph_total: 2.0 },
          { id: 30, rentable: 1, reliability2: 0.99, dph_total: 1.5 },
        ]),
      ),
    );
    const m = await fresh();
    // reliability 0.99 wins over the cheaper 0.9; 1.5 beats 2.0 on price —
    // NOT the bare minimum (1.0) the old quote path picked. 1.5 × 1.2 = 1.8.
    expect(await m.selectedOfferRateCents("rtx4090x4")).toBe(
      Math.round(1.5 * 100 * m.SELL_MARKUP),
    );
    // the rental path selects exactly this offer
    expect((await m.selectLiveOffer("rtx4090x4"))?.id).toBe(30);
  });

  it("returns null when no offer has a finite positive dph_total", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        bundlesOf([
          { id: 1, rentable: 1, dph_total: null },
          { id: 2, rentable: 1 },
          { id: 3, rentable: 1, dph_total: -1 },
        ]),
      ),
    );
    const m = await fresh();
    expect(await m.selectedOfferRateCents("rtx4090x4")).toBeNull();
    expect(await m.selectLiveOffer("rtx4090x4")).toBeNull();
  });

  it("returns null when the search fails (unavailable, never the catalog estimate)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("upstream 500", { status: 500 })),
    );
    const m = await fresh();
    expect(await m.selectedOfferRateCents("rtx4090x4")).toBeNull();
  });
});