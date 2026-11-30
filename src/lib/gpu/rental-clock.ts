import { fmt } from "@/lib/payment-display";

/**
 * The rental clock: what is left to spend, and which teardown rule is closest.
 *
 * This is the one place the rent-to-time arithmetic lives. It used to sit in a
 * screen's render path, with its warning threshold coupled to a poll interval
 * by a comment, while the server destroyed the instance from a different value
 * in a different module.
 *
 * Pure and view-layer only, like `payment-display`: no React, no database, no
 * network. Both the client screens and the server's idle rule read it, so the
 * warning a user sees and the destruction that follows cannot disagree.
 */

/** Under this many seconds of paid time left, the balance warning shows. */
export const TEARDOWN_WARN_SECONDS = 300;

/**
 * How often a screen must refresh for the warning to appear before teardown.
 * A screen that polls slower than this would miss the window entirely; the
 * test that pins it fails if the two drift apart.
 */
export const WATCH_INTERVAL_MS = 10_000;

/** Which rule is about to take the instance away. */
export type TeardownCause = "balance" | "idle";

export interface RentalClock {
  /** Seconds of paid time left on the pack. */
  balanceSeconds: number;
  /** Whole hours left, for copy that says "runs out after Nh". */
  hoursLeft: number;
  /** The warning copy, or null when there is nothing to warn about yet. */
  warning: string | null;
  /** The rule that will end the rental, or null when neither is close. */
  cause: TeardownCause | null;
}

/**
 * Read the clock. `idleSecondsLeft` is how long until the idle rule would stop
 * the instance, when the caller knows it; the closer of the two rules wins,
 * because that is the one the user is about to lose.
 */
export function rentalClock(input: {
  balanceSeconds: number;
  /** Whole cents/hour, or null when the market has no price. */
  rateCents: number | null;
  /** Seconds until the idle rule destroys the instance, when known. */
  idleSecondsLeft?: number | null;
}): RentalClock {
  const { balanceSeconds, rateCents, idleSecondsLeft } = input;
  const hoursLeft = Math.floor(Math.max(0, balanceSeconds) / 3600);

  const balanceSoon = balanceSeconds > 0 && balanceSeconds <= TEARDOWN_WARN_SECONDS;
  const idleSoon =
    typeof idleSecondsLeft === "number" && idleSecondsLeft >= 0 && idleSecondsLeft <= TEARDOWN_WARN_SECONDS;

  // The balance rule ends a rental for good; the idle rule only pauses it. When
  // both are close, the balance is the one to say out loud.
  const cause: TeardownCause | null = balanceSoon ? "balance" : idleSoon ? "idle" : null;

  if (!cause) return { balanceSeconds, hoursLeft, warning: null, cause: null };

  const price = rateCents === null ? "" : ` at $${(rateCents / 100).toFixed(2)}/h`;
  const warning =
    cause === "balance"
      ? `${fmt(balanceSeconds)} of paid time left${price} — buy more now or the instance is destroyed automatically, ending chats served by it.`
      : `No activity for a while — the instance stops automatically unless you keep using it. Paid time (${fmt(balanceSeconds)}) is untouched.`;

  return { balanceSeconds, hoursLeft, warning, cause };
}
