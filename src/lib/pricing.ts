// Pricing for prepaid time-credit blocks, derived from the Modal serving cost.
//
// Current basis (2026-12-01), serving `scripts/modal/qwen38_strata.py`:
// - `modal billing rates`: RTX-PRO-6000 = $3.03/hour. Strata's cuda13 image
//   ships sm_75/86/89/120 kernels only, so the H200 cannot run it; this is the
//   one Modal GPU that serves this pack at interactive speed.
// - One GPU, min 0 / max 1 container, 600 s scaledown. Only one user streams at
//   a time (the per-account chat lock), so one GPU is the whole marginal cost.
// - Target margin: 35% on top of cost, i.e. price = cost * 1.35.
//
// $3.03 * 1.35 = $4.0905/hour, sold at $4.10.
//
// The sold rate is written out rather than computed from the cost so that a
// change in Modal's pricing cannot silently move what customers are charged.
// When the GPU or the margin changes, update PRICE_PER_HOUR_USD in the same
// commit; the test pins the derivation so the two cannot drift apart unnoticed.
//
// Modal bills GPU uptime, including the 600 s scaledown tail; the app bills
// generation seconds. A credit hour therefore covers a GPU hour only while
// sessions stay dense enough that the container does not idle-scale between
// them (>= ~6 min of billed generation per container start). Sparse traffic
// costs more than the rate, densely packed traffic costs less.

/** Modal list price for the serving GPU, USD/hour. */
export const MODAL_GPU_COST_USD_PER_HOUR = 3.03;

/** Target margin on top of Modal cost, as a multiplier of 1 + margin. */
export const GROSS_MARGIN = 0.35;

/**
 * Sold rate, USD/hour: cost plus the target margin, rounded up to whole cents.
 * Spelled out because this is what a customer is charged; the test asserts it
 * equals the derivation from the two constants above.
 */
export const PRICE_PER_HOUR_USD = 4.1;

export interface Tier {
  hours: number;
  discount: number; // fraction, 0..0.30: 5 points per tier from 1h
}

/**
 * Block sizes and their discounts. The ladder is uniform: 0% on the 1h block,
 * then 5 percentage points more on every following block up to 30%.
 */
export const TIERS: readonly Tier[] = [
  { hours: 1, discount: 0 },
  { hours: 3, discount: 0.05 },
  { hours: 6, discount: 0.1 },
  { hours: 12, discount: 0.15 },
  { hours: 24, discount: 0.2 },
  { hours: 72, discount: 0.25 },
  { hours: 120, discount: 0.3 },
];

function tierFor(hours: number): Tier {
  const tier = TIERS.find((t) => t.hours === hours);
  if (!tier) {
    throw new Error(`Unknown block size: ${hours}h`);
  }
  return tier;
}

/** Price of a block in whole USD cents (rounded half-up, no float drift). */
export function priceUsdCents(hours: number): number {
  const tier = tierFor(hours);
  // Work in integer cents: PRICE_PER_HOUR_USD is already cent-aligned.
  const baseCents = Math.round(PRICE_PER_HOUR_USD * 100) * hours;
  const discountBp = Math.round(tier.discount * 10000); // basis points
  const net = baseCents * (10000 - discountBp);
  // Round half-up on the scaled value.
  return Math.floor((net + 5000) / 10000);
}

/** Seconds of model time in a block. */
export function secondsForBlock(hours: number): number {
  tierFor(hours); // validates
  return hours * 3600;
}

/** The headline rate as display text, e.g. "$4.10/h". */
export function pricePerHourLabel(): string {
  return `$${PRICE_PER_HOUR_USD.toFixed(2)}/h`;
}

export { tierFor };
