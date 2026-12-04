import xmrIcon from "cryptocurrency-icons/svg/color/xmr.svg";
import { type IconAsset } from "@/lib/icon-url";

/**
 * Coin icon map, keyed by the coin id the picker receives.
 *
 * Only XMR is offered today (`OFFERED_COINS=xmr`, see `purchasableCoins()`), so
 * only XMR has an icon. The map is deliberately not padded with the other
 * `cryptocurrency-icons` assets: an icon that cannot be reached is dead weight,
 * and re-enabling a coin is one import here plus one entry in `OFFERED_COINS`.
 *
 * The picker falls back to the coin's initial when an id has no entry, so a coin
 * added to `OFFERED_COINS` before its icon renders a letter rather than nothing.
 */
const ICONS: Record<string, IconAsset> = {
  xmr: xmrIcon,
};

export function iconFor(coin: string): IconAsset | undefined {
  return ICONS[coin];
}
