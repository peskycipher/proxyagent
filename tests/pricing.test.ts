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
  it("prices the four tiers exactly, in cents", () => {
    // 6.36/h. 12h @ 100% => $76.32
    expect(priceUsdCents(12)).toBe(7632);
    // 24h @ 95% => $145.01 (half-up)
    expect(priceUsdCents(24)).toBe(14501);
    // 72h @ 90% => $412.13 (half-up)
    expect(priceUsdCents(72)).toBe(41213);
    // 120h @ 85% => $648.72
    expect(priceUsdCents(120)).toBe(64872);
  });

  it("derives the rate from the Modal GPU cost plus the 40% margin", () => {
    // Modal H200 list price and the margin are the inputs; the sold rate is
    // the only thing that may change when either moves.
    expect(PRICE_PER_HOUR_USD).toBe(
      Math.ceil(MODAL_GPU_COST_USD_PER_HOUR * (1 + GROSS_MARGIN) * 100) / 100,
    );
    expect(PRICE_PER_HOUR_USD).toBe(6.36);
    expect(MODAL_GPU_COST_USD_PER_HOUR).toBe(4.54);
    expect(GROSS_MARGIN).toBe(0.4);
  });

  it("converts blocks to seconds", () => {
    expect(secondsForBlock(12)).toBe(43200);
    expect(secondsForBlock(120)).toBe(432000);
  });

  it("exposes the documented tiers", () => {
    expect(TIERS.map((t) => t.hours)).toEqual([1, 3, 6, 12, 24, 72, 120]);
    expect(TIERS.map((t) => t.discount)).toEqual([0, 0, 0, 0, 0.05, 0.1, 0.15]);
    for (const t of TIERS) expect(tierFor(t.hours)).toBe(t);
  });

  it("formats the headline rate for the pricing chart", () => {
    expect(pricePerHourLabel()).toBe("$6.36/h");
  });

  it("rejects unknown block sizes", () => {
    expect(() => priceUsdCents(10)).toThrow();
    expect(() => priceUsdCents(0)).toThrow();
    expect(() => priceUsdCents(-3)).toThrow();
  });
});
