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
  it("prices each block at 4.10/h less its tier discount", () => {
    // 0% on 1h, then 5 points more per block: 5, 10, 15, 20, 25, 30.
    expect(priceUsdCents(1)).toBe(410);
    expect(priceUsdCents(3)).toBe(1169); // 12.30 less 5%
    expect(priceUsdCents(6)).toBe(2214); // 24.60 less 10%
    expect(priceUsdCents(12)).toBe(4182); // 49.20 less 15%
    expect(priceUsdCents(24)).toBe(7872); // 98.40 less 20%
    expect(priceUsdCents(72)).toBe(22140); // 295.20 less 25%
    expect(priceUsdCents(120)).toBe(34440); // 492.00 less 30%
  });

  it("sells at the serving GPU's cost plus the target margin", () => {
    // The rate is what customers pay; the constants are what it costs and the
    // margin it targets. Selling below metered cost is the failure here, and
    // so is quietly changing the price when Modal changes a rate.
    expect(MODAL_GPU_COST_USD_PER_HOUR).toBe(3.03);
    expect(GROSS_MARGIN).toBe(0.35);
    expect(PRICE_PER_HOUR_USD).toBe(
      Math.ceil(MODAL_GPU_COST_USD_PER_HOUR * (1 + GROSS_MARGIN) * 100) / 100,
    );
    expect(PRICE_PER_HOUR_USD).toBe(4.1);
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
    expect(pricePerHourLabel()).toBe("$4.10/h");
  });

  it("rejects unknown block sizes", () => {
    expect(() => priceUsdCents(10)).toThrow();
    expect(() => priceUsdCents(0)).toThrow();
    expect(() => priceUsdCents(-3)).toThrow();
  });
});
