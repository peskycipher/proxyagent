// Pricing for prepaid time-credit blocks, derived from the Modal serving cost.
//
// Measured basis (2026-11-30):
// - `modal billing rates`: Nvidia H200 = $4.54/hour.
// - `modal function info qwen38-flash-next/serve`: GPU(s) = H200 x 1, min 0 /
//   max 1 container, scaledown window 600 s. Only one user streams at a time
//   (the per-account chat lock), so one H200 is the whole marginal cost.
// - Target margin: 35% on top of cost, i.e. price = cost * 1.35.
//
// $4.54 * 1.35 = $6.129/hour, sold at $6.13.
//
// Modal bills GPU uptime, including the 600 s scaledown tail; the app bills
// generation seconds. A credit hour therefore covers a GPU hour only while
// sessions stay dense enough that the container does not idle-scale between
// them (>= ~6 min of billed generation per container start). Sparse traffic
// costs more than the rate, densely packed traffic costs less.

/** Modal list price for the serving GPU, USD/hour. */
export const MODAL_GPU_COST_USD_PER_HOUR = 4.54;

/** Margin on top of Modal cost, as a multiplier of 1 + margin. */
export const GROSS_MARGIN = 0.35;

/** Sold rate: Modal cost plus the margin, rounded up to whole cents. */
export const PRICE_PER_HOUR_USD =
  Math.ceil(MODAL_GPU_COST_USD_PER_HOUR * (1 + GROSS_MARGIN) * 100) / 100;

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

/** The headline rate as display text, e.g. "$6.13/h". */
export function pricePerHourLabel(): string {
  return `$${PRICE_PER_HOUR_USD.toFixed(2)}/h`;
}

export { tierFor };
