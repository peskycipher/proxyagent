import { describe, expect, it } from "vitest";
import {
  CLUSTERS,
  MODELS,
  clusterById,
  packSeconds,
  packUsdCents,
  pickBestOffer,
  rateUsdCents,
  offerSearchBody,
} from "@/lib/gpu/catalog";

describe("gpu catalog pricing", () => {
  it("cluster ids are unique and models only reference real clusters", () => {
    const ids = new Set(CLUSTERS.map((c) => c.id));
    expect(ids.size).toBe(CLUSTERS.length);
    for (const m of MODELS) for (const c of m.clusters) expect(ids.has(c)).toBe(true);
  });

  it("sells at the vast instance rate (SELL_MARKUP=1 today)", () => {
    expect(rateUsdCents("rtx4090x8")).toBe(320); // ~$3.20/h in the vast.sh table
    expect(rateUsdCents("rtx3090x4")).toBe(120);
  });

  it("pack price = rate × hours, same tier discounts as the shared pods", () => {
    // 12h @ $3.20/h, no discount: $38.40
    expect(packUsdCents("rtx4090x8", 12)).toBe(3840);
    // 24h @ $3.20/h, -5%: $72.96
    expect(packUsdCents("rtx4090x8", 24)).toBe(7296);
    // 120h @ $1.20/h, -15%: $122.40
    expect(packUsdCents("rtx3090x4", 120)).toBe(12240);
  });

  it("rejects unknown clusters and block sizes", () => {
    expect(() => packUsdCents("nope", 12)).toThrow(/Unknown cluster/);
    expect(() => packUsdCents("rtx4090x8", 13)).toThrow(/Unknown block size/);
  });

  it("a pack of hours is that many seconds", () => {
    expect(packSeconds(24)).toBe(86400);
  });

  it("search body matches the live /bundles/ filter shape", () => {
    const body = offerSearchBody("rtx4090x8");
    expect(body.gpu_name).toEqual({ in: ["RTX 4090"] });
    expect(body.num_gpus).toEqual({ gte: "8" });
    expect(body.gpu_ram).toEqual({ gte: 24000 });
  });
});

describe("pickBestOffer", () => {
  it("returns null when nothing is rentable", () => {
    expect(pickBestOffer([{ id: 1, rentable: false }])).toBeNull();
    expect(pickBestOffer([])).toBeNull();
  });

  it("prefers reliability, then price, then id", () => {
    const best = pickBestOffer([
      { id: 10, rentable: true, reliability2: 0.9, priceDolhr: 1.0 },
      { id: 20, rentable: true, reliability2: 0.99, priceDolhr: 2.0 },
      { id: 30, rentable: true, reliability2: 0.99, priceDolhr: 1.5 },
    ]);
    expect(best?.id).toBe(30);
  });

  it("breaks full ties deterministically by lowest id and skips unrentable rows", () => {
    const best = pickBestOffer([
      { id: 7, rentable: false, reliability2: 1 },
      { id: 9, rentable: true, reliability2: 0.5, priceDolhr: null },
      { id: 8, rentable: true, reliability2: 0.5, priceDolhr: null },
    ]);
    expect(best?.id).toBe(8);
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
