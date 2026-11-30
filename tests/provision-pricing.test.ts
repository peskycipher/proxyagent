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
    quoteCluster: provision.quoteCluster,
    selectLiveOffer: provision.selectLiveOffer,
    selectRentableOffer: provision.selectRentableOffer,
    createInstance: provision.createInstance,
    VastProvisionError: provision.VastProvisionError,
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

describe("quoteCluster (the shared live rate source)", () => {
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
    const quote = await m.quoteCluster("rtx4090x4");
    expect(quote.rateCents).toBe(Math.round(1.5 * 100 * m.SELL_MARKUP));
    // The packs are priced from that same rate, so the charge cannot drift.
    for (const pack of quote.packs ?? []) {
      expect(pack.cents).toBeGreaterThan(0);
    }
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
    const quote = await m.quoteCluster("rtx4090x4");
    expect(quote.rateCents).toBeNull();
    expect(quote.packs).toBeNull(); // unpriced: no pack can be bought
    expect(await m.selectLiveOffer("rtx4090x4")).toBeNull();
  });

  it("returns null when the search fails (unavailable, never the catalog estimate)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("upstream 500", { status: 500 })),
    );
    const m = await fresh();
    const quote = await m.quoteCluster("rtx4090x4");
    expect(quote.rateCents).toBeNull();
    expect(quote.rentable).toBe(false); // search failed: nothing to rent
  });
});

describe("paid balance on a rentable-but-unpriced market (review r2 MEDIUM fix)", () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.VAST_API_KEY = "test-key";
  });

  it("a rentable offer with a missing dph_total still RENTS — the quote stays unavailable", async () => {
    // The exact review case: the market holds one rentable offer whose only
    // problem is price validity. Quote/purchase remain fail-closed (null),
    // but a paid-balance start rents the offer — paid time needs no sale
    // quote (createInstance PUTs /asks/{id} with price: null).
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        urls.push(url);
        if (url.includes("/bundles/")) {
          return bundlesOf([{ id: 30, rentable: 1, reliability2: 0.99, dph_total: null }]);
        }
        if (url.includes("/asks/30/")) {
          return new Response(JSON.stringify({ success: true, new_contract: 777 }), {
            status: 200,
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );
    const m = await fresh();
    expect(await m.selectLiveOffer("rtx4090x4")).toBeNull(); // quote: unavailable
    const quote = await m.quoteCluster("rtx4090x4");
    expect(quote.rateCents).toBeNull(); // charge: refused
    expect(quote.packs).toBeNull();
    // rental: deterministic fallback selects the unpriced offer and rents it
    expect((await m.selectRentableOffer("rtx4090x4"))?.id).toBe(30);
    expect(await m.createInstance("rtx4090x4", "k1", "u1")).toBe(777);
    expect(urls.some((u) => u.includes("/asks/30/"))).toBe(true);
    // the quote tells the UI a start IS possible even at rate null
    expect(quote.rentable).toBe(true);
  });

  it("nothing rentable → the start genuinely cannot happen (createInstance refuses)", async () => {
    // Every offer non-rentable: neither a quote nor a rental exists. This is
    // the boundary where UI copy must NOT promise a start.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => bundlesOf([{ id: 1, rentable: false, dph_total: 2.0 }])),
    );
    const m = await fresh();
    expect(await m.selectLiveOffer("rtx4090x4")).toBeNull();
    expect(await m.selectRentableOffer("rtx4090x4")).toBeNull();
    const quote = await m.quoteCluster("rtx4090x4");
    expect(quote.rateCents).toBeNull();
    expect(quote.rentable).toBe(false);
    await expect(m.createInstance("rtx4090x4", "k1", "u1")).rejects.toThrow(/no rentable offers/);
  });

  it("search failure → reports not rentable; the start fails until the market answers", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("upstream 500", { status: 500 })),
    );
    const m = await fresh();
    // Unknown market: rateCents null AND rentable false — no start promise.
    const quote = await m.quoteCluster("rtx4090x4");
    expect(quote.rateCents).toBeNull();
    expect(quote.rentable).toBe(false);
    await expect(m.createInstance("rtx4090x4", "k1", "u1")).rejects.toThrow(
      m.VastProvisionError,
    );
  });
});
describe("the modal payload keeps the field name its consumer reads", () => {
  // Regression: /api/gpu/options switched to the raw quote, whose pack entries
  // carry `cents`, while the My-GPU modal reads `usdCents`. Every pack button
  // rendered $NaN and stayed enabled.
  it("options serialises pack prices as usdCents", async () => {
    const fs = await import("node:fs");
    const src = fs.readFileSync("src/app/api/gpu/options/route.ts", "utf8");
    // The route must map the quote's cents to the modal's usdCents.
    expect(src).toMatch(/usdCents:\s*pack\.cents/);
    // And the modal must still read that name.
    const modal = fs.readFileSync("src/components/chat/my-gpu-modal.tsx", "utf8");
    expect(modal).toMatch(/usdCents/);
  });
});

describe("the offered model's captured context reaches the rental launch", () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.VAST_API_KEY = "test-key";
  });

  /** Captures the `onstart` the create call PUTs, and answers with an id. */
  async function onstartFor(
    opts?: Parameters<Awaited<ReturnType<typeof fresh>>["createInstance"]>[3],
  ): Promise<string> {
    let onstart = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: { body?: string }) => {
        const url = String(input);
        if (url.includes("/bundles/")) {
          return bundlesOf([{ id: 30, rentable: 1, reliability2: 0.99, dph_total: 2 }]);
        }
        if (url.includes("/asks/30/")) {
          onstart = String(JSON.parse(init?.body ?? "{}").onstart ?? "");
          return new Response(JSON.stringify({ new_contract: 778 }), { status: 200 });
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );
    const m = await fresh();
    await m.createInstance("rtx4090x4", "k1", "u1", opts);
    return onstart;
  }

  it("exports RENTAL_CONTEXT before the onstart script runs", async () => {
    // Without this the launch served 262144 whatever the model row said, so an
    // admin's smaller capture still paid for — and declared — the full window.
    const onstart = await onstartFor({
      hfRepo: "owner/model",
      modelName: "Served",
      modelFiles: [],
      contextTokens: 8192,
    });
    const exportAt = onstart.indexOf("export RENTAL_CONTEXT=");
    const launchAt = onstart.indexOf("./setup.sh");
    expect(exportAt).toBeGreaterThan(-1);
    expect(launchAt).toBeGreaterThan(exportAt);
    expect(onstart).toContain('export RENTAL_CONTEXT="8192"');
  });

  it("leaves the launch fallback alone when the model captured no context", async () => {
    const onstart = await onstartFor();
    expect(onstart).not.toContain("export RENTAL_CONTEXT=");
    expect(onstart).toContain('RENTAL_CONTEXT="${RENTAL_CONTEXT:-262144}"');
  });
});

