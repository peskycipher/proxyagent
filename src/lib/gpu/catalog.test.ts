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

  it("sells at the vast instance rate plus the platform margin (SELL_MARKUP)", () => {
    // ~$3.20/h in the vast.sh table + 20% = $3.84/h
    expect(rateUsdCents("rtx4090x8")).toBe(384);
    expect(rateUsdCents("rtx3090x4")).toBe(144);
  });

  it("pack price = rate × hours, same tier discounts as the shared pods", () => {
    // 12h @ $3.84/h, no discount: $46.08
    expect(packUsdCents("rtx4090x8", 12)).toBe(4608);
    // 24h @ $3.84/h, -5%: $87.552 → $87.55
    expect(packUsdCents("rtx4090x8", 24)).toBe(8755);
    // 120h @ $1.44/h, -15%: $146.88
    expect(packUsdCents("rtx3090x4", 120)).toBe(14688);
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

  it("ranks on dphTotal — the field vast actually returns — over the legacy fallback", () => {
    const best = pickBestOffer([
      // Higher price only visible via dphTotal; the fallback fields are unset
      // so an old ranking on priceDolhr alone would tie and pick the lower id.
      { id: 30, rentable: true, reliability2: 0.99, dphTotal: 2.5 },
      { id: 10, rentable: true, reliability2: 0.99, dphTotal: 1.8 },
    ]);
    expect(best?.id).toBe(10);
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
