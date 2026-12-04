import { describe, it, expect } from "vitest";
import {
  billedSeconds,
  clockSeconds,
  clockRemainingMs,
  openClock,
} from "@/lib/chat/billable-seconds";

/**
 * Billable seconds is the whole billing rule for a stream: elapsed wall time
 * rounded up to a whole second, never below one, never more than the balance
 * held at admission. Every case below is a value a caller can observe —
 * teardown's debit — not an internal.
 */
describe("billedSeconds", () => {
  it("rounds elapsed time up to whole seconds", () => {
    expect(billedSeconds(0, 1_500, 100)).toBe(2); // ceil(1.5s)
    expect(billedSeconds(0, 1_000, 100)).toBe(1);
    expect(billedSeconds(0, 0, 100)).toBe(1); // a stream that ran bills one second
  });

  it("never bills more than the admission balance", () => {
    // The bug 508ff19 fixed: the meter rounded a 1s balance up to 2, the
    // guarded debit refused, teardown was skipped. The cap makes it 1.
    expect(billedSeconds(0, 1_500, 1)).toBe(1);
    expect(billedSeconds(0, 60_000, 3)).toBe(3);
  });

  it("bills nothing for a spent account", () => {
    expect(billedSeconds(0, 10_000, 0)).toBe(0);
    expect(billedSeconds(0, 10_000, 0.5)).toBe(0);
  });

  it("never bills a negative or negative-cap value", () => {
    expect(billedSeconds(5_000, 1_000, 100)).toBe(1); // clock moved backwards
    expect(billedSeconds(0, 10_000, -5)).toBe(0);
  });
});

describe("the clock", () => {
  it("opens at the given instant and accrues from there", () => {
    const c = openClock(100, 1_000);
    expect(clockSeconds(c, 1_000)).toBe(1);
    expect(clockSeconds(c, 11_000)).toBe(10);
    expect(clockSeconds(c, 200_000)).toBe(100); // capped, not 199
  });

  it("reports the remaining billable time before the cap", () => {
    const c = openClock(10, 1_000);
    expect(clockRemainingMs(c, 1_000)).toBe(10_000);
    expect(clockRemainingMs(c, 4_000)).toBe(7_000);
    expect(clockRemainingMs(c, 30_000)).toBe(0); // never negative
  });

  it("starts from the admission balance, so warmup cannot consume it", () => {
    // Warmup runs for minutes before the clock opens. The cap is the balance
    // at admission, and the clock is opened afterwards — the two facts that
    // make free warmup free.
    const c = openClock(3, 500_000);
    expect(clockSeconds(c, 501_000)).toBe(1);
    expect(clockRemainingMs(c, 501_000)).toBe(2_000);
  });
});
