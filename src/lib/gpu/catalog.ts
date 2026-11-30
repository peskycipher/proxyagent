/**
 * Dedicated-GPU catalog: the GPU clusters vast.sh recommends for each
 * rentable model, as data instead of a printed table.
 *
 * Rows are verbatim from ~/Projects/vast/vast.sh's "GPU recommendations
 * (256K KV)" table for the model it deploys (IQ3_S weights ~84 GB, 256K KV
 * adds ~20-40 GB). costHrUsd is vast.ai's typical rent estimate — kept for
 * the table's shape only: every quote (portal, My-GPU modal, purchase charge)
 * prices from the LIVE market through the selector in provision.ts, and a
 * missing live price is shown as unavailable instead of this estimate.
 *
 * Pure module (no env, no fetch) so pricing and offer selection are unit-
 * testable; live offer search + rental live in ./provision.ts.
 */

import { TIERS, secondsForBlock } from "@/lib/pricing";

export interface GpuCluster {
  id: string;
  gpuName: string;
  numGpus: number;
  gpuRamGb: number;
  vcpu: number;
  hostRamGb: number;
  /** Typical vast.ai rent, USD/hour (vast.sh estimate). */
  costHrUsd: number;
  /** Approx tok/s at 256K context (vast.sh estimate). */
  estTokS: number;
  /** vast.sh recommendation label. */
  note: string;
}

export interface GpuModel {
  id: string;
  /** The name llama-server/Strata serves (--alias); must match LLAMA_MODEL_ID sent to it. */
  name: string;
  clusters: string[];
}

/** Pack sale markup over vast's instance rate: 1.2 = +20% platform margin. */
export const SELL_MARKUP = 1.2;

/** Instance disk: 84 GB weights + shards + headroom (vast.sh --disk 200). */
export const DISK_GB = 200;

export const CLUSTERS: readonly GpuCluster[] = [
  { id: "rtx4090x4", gpuName: "RTX 4090", numGpus: 4, gpuRamGb: 24, vcpu: 16, hostRamGb: 64, costHrUsd: 1.6, estTokS: 8, note: "minimum" },
  { id: "rtx4090x8", gpuName: "RTX 4090", numGpus: 8, gpuRamGb: 24, vcpu: 32, hostRamGb: 128, costHrUsd: 3.2, estTokS: 16, note: "optimal" },
  { id: "rtx3090x4", gpuName: "RTX 3090", numGpus: 4, gpuRamGb: 24, vcpu: 16, hostRamGb: 64, costHrUsd: 1.2, estTokS: 6, note: "minimum (value)" },
  { id: "rtx3090x8", gpuName: "RTX 3090", numGpus: 8, gpuRamGb: 24, vcpu: 32, hostRamGb: 128, costHrUsd: 2.4, estTokS: 12, note: "optimal" },
  { id: "a100sxmx1", gpuName: "A100 SXM4", numGpus: 1, gpuRamGb: 80, vcpu: 16, hostRamGb: 128, costHrUsd: 1.8, estTokS: 14, note: "minimum" },
  { id: "a100sxmx2", gpuName: "A100 SXM4", numGpus: 2, gpuRamGb: 80, vcpu: 32, hostRamGb: 256, costHrUsd: 3.6, estTokS: 28, note: "optimal" },
  { id: "a100pcix2", gpuName: "A100 PCIe", numGpus: 2, gpuRamGb: 80, vcpu: 32, hostRamGb: 256, costHrUsd: 2.9, estTokS: 24, note: "balanced" },
  { id: "h100sxmx1", gpuName: "H100 SXM", numGpus: 1, gpuRamGb: 80, vcpu: 16, hostRamGb: 128, costHrUsd: 2.5, estTokS: 22, note: "minimum (fastest single)" },
  { id: "h100sxmx2", gpuName: "H100 SXM", numGpus: 2, gpuRamGb: 80, vcpu: 32, hostRamGb: 256, costHrUsd: 5.0, estTokS: 44, note: "optimal" },
  { id: "rtx6000adax2", gpuName: "RTX 6000 Ada", numGpus: 2, gpuRamGb: 48, vcpu: 16, hostRamGb: 128, costHrUsd: 2.2, estTokS: 18, note: "balanced" },
  { id: "rtx6000adax4", gpuName: "RTX 6000 Ada", numGpus: 4, gpuRamGb: 48, vcpu: 32, hostRamGb: 256, costHrUsd: 4.4, estTokS: 36, note: "optimal" },
  { id: "rtxa6000x4", gpuName: "RTX A6000", numGpus: 4, gpuRamGb: 48, vcpu: 32, hostRamGb: 256, costHrUsd: 3.2, estTokS: 28, note: "value-optimal" },
];

export const MODELS: readonly GpuModel[] = [
  {
    id: "qwen3.8-flash-next",
    name: "Qwen3.8-Flash-Next Abliterated Uncensored Turbo Brilliance",
    clusters: CLUSTERS.map((c) => c.id),
  },
];

export function clusterById(id: string): GpuCluster | undefined {
  return CLUSTERS.find((c) => c.id === id);
}

export function modelById(id: string): GpuModel | undefined {
  return MODELS.find((m) => m.id === id);
}

/** A model's captured run parameters, as far as VRAM sizing cares. */
export interface ModelFit {
  /** Total weights across the quant's shards, GB. */
  weightsGb?: number;
  /** Context the KV cache is sized for. */
  contextTokens?: number;
  /** Clusters chosen by hand, when no weights were captured (the built-in). */
  clusterIds?: string[];
}

/**
 * Approximate VRAM a model needs: weights plus an fp16 KV cache sized for the
 * captured context (12 sparse-attention layers, 2 KV heads). Pure and
 * DB-free, so both the server and the admin's browser can derive it.
 */
export function vramNeedGb(fit: ModelFit): number {
  const weights = fit.weightsGb ?? 0;
  const context = fit.contextTokens ?? 262144;
  const kvGb = (12 * 2 * 2 * 2 * 128 * context) / 1e9;
  return weights + kvGb;
}

/** Clusters whose total VRAM holds the weights plus the KV cache. */
export function clustersFitting(fit: ModelFit): GpuCluster[] {
  if (!fit.weightsGb) return [];
  const needGb = vramNeedGb(fit);
  return CLUSTERS.filter((c) => c.gpuRamGb * c.numGpus >= needGb);
}

/**
 * Why a model matches no catalog cluster, in the admin's own terms. Null when
 * it matches at least one. The list is derived from the captured weights and
 * context, so "no match" must name the figure that excluded every cluster
 * rather than leave an empty select.
 */
export function clusterShortfall(fit: ModelFit): string | null {
  // A model with a stored cluster list needs no derivation (the built-in).
  if (!fit.weightsGb && fit.clusterIds && fit.clusterIds.length > 0) return null;
  if (clustersFitting(fit).length > 0) return null;
  if (!fit.weightsGb) {
    return "No GPU cluster is selected for this model. Pick at least one, or capture its weights so clusters can be derived.";
  }
  const context = fit.contextTokens ?? 262144;
  const needGb = vramNeedGb(fit);
  const largest = CLUSTERS.reduce((a, c) => Math.max(a, c.gpuRamGb * c.numGpus), 0);
  return `Needs about ${needGb.toFixed(1)} GB of VRAM (${fit.weightsGb.toFixed(1)} GB weights plus KV at a ${Math.round(context / 1024)}K context); the largest catalog cluster holds ${largest} GB. Lower the captured context or choose a smaller quant.`;
}

/**
 * Sell rate of a LIVE offer in whole USD cents per hour: the platform margin
 * applied DIRECTLY to the offer's dph_total — never scaled by the cluster GPU
 * count ("per-GPU" names the pack type, not the rate's unit; owner decision,
 * slice 03). The one margin application for every per-GPU surface: portal
 * table, My-GPU modal and the purchase charge all price through this.
 * Math.round(1.40 * 100 * 1.2) = 168 → $1.68/h.
 */
export function sellRateCentsFromDph(dphTotal: number): number {
  return Math.round(dphTotal * 100 * SELL_MARKUP);
}

/**
 * Pack price in whole USD cents at a given hourly rate (catalog or live) —
 * same block sizes and discounts either way. Shared by the portal display
 * and the purchase charge so they cannot drift apart.
 */
export function packUsdCentsFromRate(rateCents: number, hours: number): number {
  const tier = TIERS.find((t) => t.hours === hours);
  if (!tier) throw new Error(`Unknown block size: ${hours}h`);
  const discountBp = Math.round(tier.discount * 10000);
  const net = rateCents * hours * (10000 - discountBp);
  return Math.floor((net + 5000) / 10000); // round half-up, integer math
}

/**
 * The priced answer for one cluster: what it costs now, what the packs cost,
 * and whether anything can be rented. One shape for every caller, so the
 * portal, the My-GPU modal, and the purchase charge cannot quote differently.
 *
 * `rateCents === null` means no qualifying live price (unpriced market or a
 * failed search): packs are null and the UI shows "Price unavailable", never a
 * catalogue estimate. `rentable` stays independent of price, because a paid
 * balance can start an unpriced-but-rentable offer.
 */
export interface ClusterQuote {
  clusterId: string;
  /** Sell rate in whole USD cents per hour, or null when unavailable. */
  rateCents: number | null;
  /** Pack prices at this rate, or null alongside a null rate. */
  packs: PackQuote[] | null;
  /** True when at least one offer can be rented right now. */
  rentable: boolean;
}

export interface PackQuote {
  hours: number;
  discount: number;
  cents: number;
}

/** Build a quote from a live rate and rentability, or an unavailable one. */
export function quoteFromRate(
  clusterId: string,
  rateCents: number | null,
  rentable: boolean,
): ClusterQuote {
  return {
    clusterId,
    rateCents,
    packs:
      rateCents === null
        ? null
        : TIERS.map((t) => ({
            hours: t.hours,
            discount: t.discount,
            cents: packUsdCentsFromRate(rateCents, t.hours),
          })),
    rentable,
  };
}

export interface VastOffer {
  id: number;
  rentable?: boolean;
  reliability2?: number;
  /** Dollars/hour for the offer (vast's dph_total). Optional: older callers omit it. */
  dphTotal?: number | null;
  /** Legacy field vast no longer returns; kept for response-shape tolerance only. */
  priceDolhr?: number | null;
}

/** The row a screen renders for one cluster: identity, hardware, price. */
export interface ClusterView {
  id: string;
  gpuName: string;
  numGpus: number;
  /**
   * Total GB across every GPU in the cluster. Named for the unit so a render
   * cannot multiply by the GPU count a second time.
   */
  vramGb: number;
  vcpu: number;
  hostRamGb: number;
  estTokS: number;
  note: string;
  /** Whole USD cents per hour, or null when the live market holds no price. */
  rateCents: number | null;
  /** Pack prices at that rate, in whole cents, or null alongside a null rate. */
  packs: PackQuote[] | null;
  /**
   * Can this cluster be rented right now? Independent of price: a rentable but
   * unpriced offer can still be started from a paid balance.
   */
  rentable: boolean;
}

/**
 * Project a catalog cluster and its quote into the one row both surfaces
 * render: the portal's cluster table and the My-GPU modal.
 *
 * Two routes used to hand-project these numbers under different field names,
 * and disagreed about whether the memory field was a per-GPU figure or a
 * total. Each screen multiplied again, so the modal showed `numGpus` times the
 * true memory. One projection, with the unit in the name.
 *
 * Pure and DB-free so a client module can import it without pulling the
 * database into the browser bundle.
 */
export function clusterView(cluster: GpuCluster, quote: ClusterQuote): ClusterView {
  return {
    id: cluster.id,
    gpuName: cluster.gpuName,
    numGpus: cluster.numGpus,
    vramGb: cluster.gpuRamGb * cluster.numGpus,
    vcpu: cluster.vcpu,
    hostRamGb: cluster.hostRamGb,
    estTokS: cluster.estTokS,
    note: cluster.note,
    rateCents: quote.rateCents,
    packs: quote.packs,
    rentable: quote.rentable,
  };
}

/**
 * Deterministic ranking shared by both selectors: reliability descending,
 * cheapest valid dph_total ascending (an unpriced offer sorts LAST within
 * equal reliability — never ahead of a cheaper priced one), lowest id.
 */
const rankOffer = (x: VastOffer) => [
  -(x.reliability2 ?? 0),
  typeof x.dphTotal === "number" && Number.isFinite(x.dphTotal) && x.dphTotal > 0
    ? x.dphTotal
    : Infinity,
  x.id,
];

/**
 * THE priced offer selector — the single source behind the portal quote, the
 * My-GPU modal quote and the per-GPU purchase charge (provision.searchOffers
 * → here → sellRateCentsFromDph). Rentable offers with a FINITE POSITIVE
 * live dph_total only; then the shared ranking. Null when nothing qualifies
 * — that null IS the "price unavailable" state; the missing/0/negative/NaN
 * filter is what makes a quote never price an unpriced offer (a missing
 * dphTotal cannot fall back to the catalog estimate).
 */
export function pickBestOffer(offers: readonly VastOffer[]): VastOffer | null {
  const usable = offers.filter((o) => {
    const price = o.dphTotal;
    return (
      o.rentable !== false &&
      typeof price === "number" &&
      Number.isFinite(price) &&
      price > 0
    );
  });
  if (usable.length === 0) return null;
  return usable.reduce((best, o) => {
    const a = rankOffer(best);
    const b = rankOffer(o);
    return b[0] < a[0] || (b[0] === a[0] && (b[1] < a[1] || (b[1] === a[1] && b[2] < a[2]))) ? o : best;
  });
}

/**
 * THE rentable offer selector — the rental fallback: what a PAID-BALANCE
 * start can rent when the market's offers are rentable but lack a valid
 * price (an already-paid rental does not need a sale quote — the paid
 * seconds are the charge; review r2 MEDIUM, slice 03 mini-req 3). Same
 * shared ranking; no price validity requirement. Null only when nothing
 * rentable exists. Quotes and charges never use this — see pickBestOffer.
 */
export function pickBestRentableOffer(offers: readonly VastOffer[]): VastOffer | null {
  const usable = offers.filter((o) => o.rentable !== false);
  if (usable.length === 0) return null;
  return usable.reduce((best, o) => {
    const a = rankOffer(best);
    const b = rankOffer(o);
    return b[0] < a[0] || (b[0] === a[0] && (b[1] < a[1] || (b[1] === a[1] && b[2] < a[2]))) ? o : best;
  });
}

/**
 * POST /api/v0/bundles/ search body for a cluster (shape verified against
 * `vastai search offers --curl` and the live API, 2026-10-20). Disk is not
 * filtered here — vast validates it at create time.
 */
export function offerSearchBody(clusterId: string): Record<string, unknown> {
  const c = clusterById(clusterId);
  if (!c) throw new Error(`Unknown cluster: ${clusterId}`);
  return {
    verified: { eq: true },
    external: { eq: false },
    rentable: { eq: true },
    gpu_name: { in: [c.gpuName] },
    num_gpus: { gte: String(c.numGpus) },
    gpu_ram: { gte: c.gpuRamGb * 1000 }, // MB
    order: [["score", "desc"]],
    type: "on-demand",
    limit: 12,
  };
}
