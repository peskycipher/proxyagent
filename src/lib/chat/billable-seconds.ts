/**
 * Billable model time — the one clock that charges a chat stream.
 *
 * Billing basis: model time only (ADR-0001). A stream is billed from the
 * moment the upstream accepts the request, capped at the balance the account
 * held when the gate admitted it. Page-open time, warmup, and an idle tab
 * are never billed.
 *
 * The cap and the rounding live together on purpose. `stop()` rounds up to
 * whole seconds and never below one; `bill()` then clamps to what the balance
 * allows. Splitting those two rules across modules is what produced the
 * bug fixed in 508ff19 (round past the balance, refuse the debit, skip
 * teardown). One function, one test surface.
 */

/** A running stream's start, and the balance that may pay for it. */
export interface BillingClock {
  /** Epoch ms when billing began — the accepted upstream response. */
  readonly startedAt: number;
  /** Balance held at admission; the most this stream may ever bill. */
  readonly cap: number;
}

/**
 * Whole seconds billed for the elapsed wall time, capped at the balance.
 *
 * Never returns less than 0. A clock billed for under a second bills one
 * second: a stream that ran at all is charged for the second it occupied.
 * A spent account (`cap < 1`) bills nothing.
 */
export function billedSeconds(startedAt: number, now: number, cap: number): number {
  const elapsed = Math.max(0, now - startedAt);
  const measured = Math.max(1, Math.ceil(elapsed / 1000));
  return Math.min(measured, Math.max(0, Math.floor(cap)));
}

/** Open a clock at `now`, capped by the admission balance. */
export function openClock(cap: number, now: number = Date.now()): BillingClock {
  return { startedAt: now, cap };
}

/** Seconds this clock has accrued at `now`, capped by the admission balance. */
export function clockSeconds(clock: BillingClock, now: number = Date.now()): number {
  return billedSeconds(clock.startedAt, now, clock.cap);
}

/** Remaining billable milliseconds before the clock hits its cap. */
export function clockRemainingMs(clock: BillingClock, now: number = Date.now()): number {
  return Math.max(0, Math.floor(clock.cap) * 1000 - (now - clock.startedAt));
}
