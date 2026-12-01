/** The account balance as one derived state, shared by every screen.
 *  View-layer only: no React, no server code. */

/** Below this many seconds the balance is `low`: the chip and total warn and
 *  the chat page offers a purchase. */
export const LOW_BALANCE_SECONDS = 900; // 15 minutes

/**
 * - `unknown`: the first server read has not landed yet.
 * - `spent`: less than one whole second remains, so the next debit is refused.
 * - `low`: time remains, but under `LOW_BALANCE_SECONDS`.
 * - `ok`: at least `LOW_BALANCE_SECONDS` remains.
 */
export type BalanceState = "ok" | "low" | "spent" | "unknown";

/**
 * The one mapping from server-fed remaining seconds to the balance state.
 *
 * `spent` is `seconds < 1`, the ledger guard's own predicate, so the chat
 * page's redirect, the portal's disabled Chat button, and the chip agree about
 * when no time is left. A non-finite number is not a reading: `unknown`.
 */
export function balanceState(seconds: number | null | undefined): BalanceState {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return "unknown";
  if (seconds < 1) return "spent";
  if (seconds < LOW_BALANCE_SECONDS) return "low";
  return "ok";
}

/** Extra class for a balance chip or total: `"low"`, `"spent"`, or `""`. */
export function balanceTone(seconds: number | null | undefined): "" | "low" | "spent" {
  const state = balanceState(seconds);
  return state === "low" || state === "spent" ? state : "";
}

/** Whether the chat page shows the purchase banner: low or already spent. */
export function promptsPurchase(state: BalanceState): boolean {
  return state === "low" || state === "spent";
}
