import { describe, expect, it } from "vitest";
import {
  CLUSTERS,
  MODELS,
  clusterById,
  clusterShortfall,
  clusterView,
  quoteFromRate,
  packUsdCentsFromRate,
  pickBestOffer,
  pickBestRentableOffer,
  sellRateCentsFromDph,
  offerSearchBody,
} from "@/lib/gpu/catalog";

describe("gpu catalog pricing", () => {
  it("cluster ids are unique and models only reference real clusters", () => {
    const ids = new Set(CLUSTERS.map((c) => c.id));
    expect(ids.size).toBe(CLUSTERS.length);
    for (const m of MODELS) for (const c of m.clusters) expect(ids.has(c)).toBe(true);
  });

  it("the sell rate applies the margin DIRECTLY to a live dph_total (no GPU-count scaling)", () => {
    // $1.40/h × 1.2 = $1.68/h — the mockup's whole sell-rate, whatever the
    // cluster's GPU count is.
    expect(sellRateCentsFromDph(1.4)).toBe(168);
    expect(sellRateCentsFromDph(2.5)).toBe(300);
  });

  it("pack price = rate × hours, same tier discounts as the shared pods", () => {
    // 12h @ $3.84/h, no discount: $46.08
    expect(packUsdCentsFromRate(384, 12)).toBe(4608);
    // 24h @ $3.84/h, -5%: $87.552 → $87.55
    expect(packUsdCentsFromRate(384, 24)).toBe(8755);
    // 120h @ $1.68/h, -15%: $171.36
    expect(packUsdCentsFromRate(168, 120)).toBe(17136);
  });

  it("rejects unknown block sizes", () => {
    expect(() => packUsdCentsFromRate(384, 13)).toThrow(/Unknown block size/);
  });

  it("search body matches the live /bundles/ filter shape", () => {
    const body = offerSearchBody("rtx4090x8");
    expect(body.gpu_name).toEqual({ in: ["RTX 4090"] });
    expect(body.num_gpus).toEqual({ gte: "8" });
    expect(body.gpu_ram).toEqual({ gte: 24000 });
  });
});

describe("pickBestOffer (the shared priced selector)", () => {
  it("returns null when nothing is rentable or priced", () => {
    expect(pickBestOffer([{ id: 1, rentable: false, dphTotal: 1 }])).toBeNull();
    expect(pickBestOffer([])).toBeNull();
  });

  it("requires a finite positive dph_total — missing, zero, negative, non-finite don't qualify", () => {
    const offers = [
      { id: 1, rentable: true, dphTotal: null },
      { id: 2, rentable: true },
      { id: 3, rentable: true, dphTotal: 0 },
      { id: 4, rentable: true, dphTotal: -0.5 },
      { id: 5, rentable: true, dphTotal: Number.NaN },
      { id: 6, rentable: true, dphTotal: Number.POSITIVE_INFINITY },
    ];
    expect(pickBestOffer(offers)).toBeNull();
  });

  it("prefers reliability, then cheapest dph_total, then id", () => {
    const best = pickBestOffer([
      { id: 10, rentable: true, reliability2: 0.9, dphTotal: 1.0 },
      { id: 20, rentable: true, reliability2: 0.99, dphTotal: 2.0 },
      { id: 30, rentable: true, reliability2: 0.99, dphTotal: 1.5 },
    ]);
    expect(best?.id).toBe(30);
  });

  it("breaks full ties deterministically by lowest id and skips unrentable rows", () => {
    const best = pickBestOffer([
      { id: 7, rentable: false, reliability2: 1, dphTotal: 0.1 },
      { id: 9, rentable: true, reliability2: 0.5, dphTotal: 0.4 },
      { id: 8, rentable: true, reliability2: 0.5, dphTotal: 0.4 },
    ]);
    expect(best?.id).toBe(8);
  });

  it("an unpriced offer is skipped, never chosen via a catalog-fallback price", () => {
    // Highest reliability of the set — but unpriced, so the priced (1.8)
    // offer is the selection; quote and rental can never name it.
    const best = pickBestOffer([
      { id: 30, rentable: true, reliability2: 0.99 }, // missing price
      { id: 10, rentable: true, reliability2: 0.5, dphTotal: 1.8 },
    ]);
    expect(best?.id).toBe(10);
  });
});

describe("pickBestRentableOffer (the rental fallback selector)", () => {
  it("a rentable unpriced offer IS selectable — a paid start needs no sale quote", () => {
    const best = pickBestRentableOffer([
      { id: 30, rentable: true, reliability2: 0.99 }, // missing price
      { id: 10, rentable: true, reliability2: 0.5, dphTotal: 1.8 },
    ]);
    expect(best?.id).toBe(30); // reliability wins; price is not required
  });

  it("keeps the shared ranking: unpriced offers sort below priced ones within equal reliability", () => {
    const best = pickBestRentableOffer([
      { id: 5, rentable: true, reliability2: 0.9, dphTotal: null },
      { id: 6, rentable: true, reliability2: 0.9, dphTotal: 1.5 },
      { id: 7, rentable: true, reliability2: 0.9, dphTotal: 1.8 },
    ]);
    expect(best?.id).toBe(6); // price asc among priced; unpriced last
  });

  it("non-rentable and empty markets return null", () => {
    expect(pickBestRentableOffer([{ id: 1, rentable: false, dphTotal: 1 }])).toBeNull();
    expect(pickBestRentableOffer([])).toBeNull();
  });

  it("the priced selector still matches the rental selector when everything is priced", () => {
    // In all-priced markets both selectors name the same offer: the shared
    // selector stays the rental's primary source; the fallback only fires
    // when no offer qualifies on price.
    const offers = [
      { id: 10, rentable: true, reliability2: 0.9, dphTotal: 1.0 },
      { id: 30, rentable: true, reliability2: 0.99, dphTotal: 1.5 },
    ];
    expect(pickBestRentableOffer(offers)?.id).toBe(pickBestOffer(offers)?.id);
  });
});

describe("clusterById", () => {
  it("round-trips a table row", () => {
    expect(clusterById("h100sxmx2")).toMatchObject({
      gpuName: "H100 SXM",
      numGpus: 2,
      costHrUsd: 5.0,
      note: "optimal",
    });
  });
});

describe("cluster fit for a captured model", () => {
  it("a model that fits needs no explanation", () => {
    // IQ3_S is ~84 GB; at a 32K window the largest cluster (8x24 GB) holds it.
    expect(clusterShortfall({ weightsGb: 84, contextTokens: 32768 })).toBeNull();
  });

  it("names the figure that excluded every cluster", () => {
    // The largest catalog cluster holds 192 GB (4x RTX 6000 Ada, or 8x 24 GB).
    // 300 GB of weights plus KV exceeds every row.
    const why = clusterShortfall({ weightsGb: 300, contextTokens: 1048576 });
    expect(why).toMatch(/Needs about \d+(\.\d)? GB of VRAM/);
    expect(why).toMatch(/largest catalog cluster holds 192 GB/);
    // The remedy is stated, not left to guesswork.
    expect(why).toMatch(/Lower the captured context or choose a smaller quant/);
  });

  it("does not warn about the built-in model's hand-picked cluster list", () => {
    expect(clusterShortfall({ clusterIds: [...MODELS[0].clusters] })).toBeNull();
  });

  it("tells the admin when no clusters were chosen at all", () => {
    expect(clusterShortfall({})).toMatch(/No GPU cluster is selected/);
  });
});

describe("clusterView (the one row both screens render)", () => {
  const cluster = (id: string) => {
    const c = CLUSTERS.find((x) => x.id === id)!;
    return c;
  };

  it("reports total memory, once, for a multi-GPU cluster", () => {
    // The defect this replaces: the modal multiplied an already-total figure,
    // so a 4-GPU row showed 384 GB instead of 96.
    const view = clusterView(cluster("rtx4090x4"), quoteFromRate("rtx4090x4", 384, true));
    expect(view.numGpus).toBe(4);
    expect(view.vramGb).toBe(24 * 4);
  });

  it("scales with the GPU count, not the square of it", () => {
    for (const id of ["a100sxmx1", "rtx6000adax2", "rtx4090x8"]) {
      const c = cluster(id);
      const view = clusterView(c, quoteFromRate(id, 500, true));
      expect(view.vramGb).toBe(c.gpuRamGb * c.numGpus);
    }
  });

  it("carries the price in whole cents, or null when the market has none", () => {
    expect(clusterView(cluster("rtx4090x4"), quoteFromRate("rtx4090x4", 384, true)).rateCents).toBe(384);
    const unpriced = clusterView(cluster("rtx4090x4"), quoteFromRate("rtx4090x4", null, false));
    expect(unpriced.rateCents).toBeNull();
    expect(unpriced.packs).toBeNull();
  });

  it("carries rentability independently of price", () => {
    // A rentable but unpriced offer can still be started from a paid balance,
    // and the portal must not offer auto-rent when nothing is rentable.
    expect(clusterView(cluster("rtx4090x4"), quoteFromRate("rtx4090x4", null, true)).rentable).toBe(true);
    expect(clusterView(cluster("rtx4090x4"), quoteFromRate("rtx4090x4", null, false)).rentable).toBe(false);
  });

  it("passes the pack list through unchanged", () => {
    const quote = quoteFromRate("rtx4090x4", 384, true);
    expect(clusterView(cluster("rtx4090x4"), quote).packs).toBe(quote.packs);
  });
});
