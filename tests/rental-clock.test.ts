import { describe, expect, it } from "vitest";
import {
  rentalClock,
  TEARDOWN_WARN_SECONDS,
  WATCH_INTERVAL_MS,
} from "@/lib/gpu/rental-clock";

/**
 * The rental clock decides what a screen says about time left and which rule
 * ends the rental. These tests assert its answer, not a rendered string.
 */
describe("rentalClock", () => {
  it("says nothing while the pack is comfortable", () => {
    const clock = rentalClock({ balanceSeconds: 3600, rateCents: 384 });
    expect(clock.warning).toBeNull();
    expect(clock.warning).toBeNull();
    expect(clock.hoursLeft).toBe(1);
  });

  it("warns about the balance inside the window, and names the price", () => {
    const clock = rentalClock({ balanceSeconds: TEARDOWN_WARN_SECONDS - 1, rateCents: 384 });
    expect(clock.warning).toMatch(/destroyed automatically/);
    expect(clock.warning).toMatch(/of paid time left/);
    expect(clock.warning).toMatch(/\$3\.84\/h/);
    expect(clock.warning).toMatch(/destroyed automatically/);
  });

  it("does not warn about a balance that is already gone", () => {
    // Zero has no warning to give: the rental is already being torn down, and
    // "buy more now" would be advice about a decision already made.
    const clock = rentalClock({ balanceSeconds: 0, rateCents: 384 });
    expect(clock.warning).toBeNull();
    expect(clock.hoursLeft).toBe(0);
  });

  it("says the idle rule destroys the instance, and that the next start re-downloads", () => {
    const clock = rentalClock({
      balanceSeconds: 3600,
      rateCents: 384,
      idleSecondsLeft: 60,
    });
    // Idle does not pause the instance: it destroys the contract, and the next
    // start rents a fresh offer and downloads the weights again. Saying "stops"
    // and "untouched" understated that in the direction that costs the user.
    expect(clock.warning).toMatch(/destroyed automatically unless/);
    expect(clock.warning).not.toMatch(/stops automatically/);
    expect(clock.warning).toMatch(/stays on the pack/);
    expect(clock.warning).toMatch(/re-downloads/);
  });

  it("names the balance when both rules are close", () => {
    // Losing paid time is the irreversible one, so it is what the user reads.
    const clock = rentalClock({
      balanceSeconds: 120,
      rateCents: 384,
      idleSecondsLeft: 60,
    });
    expect(clock.warning).toMatch(/destroyed automatically/);
  });

  it("ignores an idle countdown that is not running", () => {
    const clock = rentalClock({ balanceSeconds: 3600, rateCents: 384, idleSecondsLeft: null });
    expect(clock.warning).toBeNull();
  });

  it("omits the price when the market has none", () => {
    const clock = rentalClock({ balanceSeconds: 60, rateCents: null });
    expect(clock.warning).toMatch(/of paid time left/);
    expect(clock.warning).not.toMatch(/\$/);
  });

  it("truncates hours rather than rounding up", () => {
    // 3599s is not "runs out after 1h"; it is under an hour.
    expect(rentalClock({ balanceSeconds: 3599, rateCents: 384 }).hoursLeft).toBe(0);
  });
});

describe("the warning window and the refresh cadence", () => {
  it("a screen refreshing at the watch interval sees the warning", () => {
    // The coupling that used to be a comment: if a screen polls slower than
    // the warning window, the notice never appears before the teardown.
    expect(WATCH_INTERVAL_MS).toBeLessThan(TEARDOWN_WARN_SECONDS * 1000);
    // With room to spare, not by a millisecond.
    expect(TEARDOWN_WARN_SECONDS * 1000 / WATCH_INTERVAL_MS).toBeGreaterThanOrEqual(4);
  });
});
