import { describe, it, expect } from "vitest";
import {
  GROSS_MARGIN,
  MODAL_GPU_COST_USD_PER_HOUR,
  PRICE_PER_HOUR_USD,
  TIERS,
  pricePerHourLabel,
  priceUsdCents,
  secondsForBlock,
  tierFor,
} from "@/lib/pricing";

describe("pricing", () => {
  it("prices each block at 6.13/h less its tier discount", () => {
    // 0% on 1h, then 5 points more per block: 5, 10, 15, 20, 25, 30.
    expect(priceUsdCents(1)).toBe(613);
    expect(priceUsdCents(3)).toBe(1747); // 18.39 less 5%
    expect(priceUsdCents(6)).toBe(3310); // 36.78 less 10%
    expect(priceUsdCents(12)).toBe(6253); // 73.56 less 15%
    expect(priceUsdCents(24)).toBe(11770); // 147.12 less 20% (half-up)
    expect(priceUsdCents(72)).toBe(33102); // 441.36 less 25%
    expect(priceUsdCents(120)).toBe(51492); // 735.60 less 30%
  });

  it("derives the rate from the Modal GPU cost plus the 35% margin", () => {
    // Modal H200 list price and the margin are the inputs; the sold rate is
    // the only thing that may change when either moves.
    expect(PRICE_PER_HOUR_USD).toBe(
      Math.ceil(MODAL_GPU_COST_USD_PER_HOUR * (1 + GROSS_MARGIN) * 100) / 100,
    );
    expect(PRICE_PER_HOUR_USD).toBe(6.13);
    expect(MODAL_GPU_COST_USD_PER_HOUR).toBe(4.54);
    expect(GROSS_MARGIN).toBe(0.35);
  });

  it("converts blocks to seconds", () => {
    expect(secondsForBlock(12)).toBe(43200);
    expect(secondsForBlock(120)).toBe(432000);
  });

  it("exposes the documented tiers", () => {
    expect(TIERS.map((t) => t.hours)).toEqual([1, 3, 6, 12, 24, 72, 120]);
    expect(TIERS.map((t) => t.discount)).toEqual([0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3]);
    for (const t of TIERS) expect(tierFor(t.hours)).toBe(t);
  });

  it("formats the headline rate for the pricing chart", () => {
    expect(pricePerHourLabel()).toBe("$6.13/h");
  });

  it("rejects unknown block sizes", () => {
    expect(() => priceUsdCents(10)).toThrow();
    expect(() => priceUsdCents(0)).toThrow();
    expect(() => priceUsdCents(-3)).toThrow();
  });
});
