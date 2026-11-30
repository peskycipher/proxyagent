/** Shared payment/balance display contracts and pure formatting helpers.
 *  View-layer only: no React, no server code. */

/** A purchasable time tier, priced via pricing.ts. */
export interface Tier {
  hours: number;
  discount: number;
  cents: number;
}

export function fmt(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const d = Math.floor(h / 24);
  if (d >= 365) {
    const rem = d % 365;
    return `${Math.floor(d / 365)}y ${Math.floor(rem / 30)}mo ${rem % 30}d ${h % 24}h ${m}m ${s}s`;
  }
  if (d >= 30) return `${Math.floor(d / 30)}mo ${d % 30}d ${h % 24}h ${m}m ${s}s`;
  if (h >= 24) return `${d}d ${h % 24}h ${m}m ${s}s`;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/** Coin id -> display label: "trc20_usdt" -> "TRC20 USDT", "btc" -> "BTC". */
export function coinLabel(coin: string): string {
  return coin.replace(/_/g, " ").toUpperCase();
}