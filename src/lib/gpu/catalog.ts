/**
 * Dedicated-GPU catalog: the GPU clusters vast.sh recommends for each
 * rentable model, as data instead of a printed table.
 *
 * Rows are verbatim from ~/Projects/vast/vast.sh's "GPU recommendations
 * (256K KV)" table for the model it deploys (IQ3_S weights ~84 GB, 256K KV
 * adds ~20-40 GB). costHrUsd is vast.ai's typical rent estimate; per the
 * billing decision, per-GPU credit packs are SOLD at that instance rate
 * (SELL_MARKUP — the portal and the My-GPU modal both price through rateUsdCents).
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
  contextWindow: number;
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
    contextWindow: 262144,
    clusters: CLUSTERS.map((c) => c.id),
  },
];

export function clusterById(id: string): GpuCluster | undefined {
  return CLUSTERS.find((c) => c.id === id);
}

export function modelById(id: string): GpuModel | undefined {
  return MODELS.find((m) => m.id === id);
}

/** Sell rate of a cluster in whole USD cents per hour (markup applied). */
export function rateUsdCents(clusterId: string): number {
  const c = clusterById(clusterId);
  if (!c) throw new Error(`Unknown cluster: ${clusterId}`);
  return Math.round(c.costHrUsd * 100 * SELL_MARKUP);
}

/** Price of a per-GPU credit pack in whole USD cents, at the catalog rate. */
export function packUsdCents(clusterId: string, hours: number): number {
  return packUsdCentsFromRate(rateUsdCents(clusterId), hours);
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

/** Seconds of dedicated instance time in a pack. */
export function packSeconds(hours: number): number {
  return secondsForBlock(hours);
}

export interface VastOffer {
  id: number;
  rentable?: boolean;
  reliability2?: number;
  /** Dollars/hour for the offer (vast's dph_total). Optional: older callers omit it. */
  dphTotal?: number | null;
  priceDolhr?: number | null;
}

/**
 * Pick the offer to rent from a /api/v0/bundles/ result: rentable offers
 * only, best reliability first, then cheapest quoted, then lowest id for
 * determinism. Null when nothing is rentable.
 */
export function pickBestOffer(offers: readonly VastOffer[]): VastOffer | null {
  const usable = offers.filter((o) => o.rentable !== false);
  if (usable.length === 0) return null;
  return usable.reduce((best, o) => {
    // Rank on the live dph_total (priceDolhr is the legacy field name vast
    // no longer returns); reliability first, then cheapest, then lowest id.
    const rank = (x: VastOffer) => [-(x.reliability2 ?? 0), x.dphTotal ?? x.priceDolhr ?? Infinity, x.id];
    const a = rank(best);
    const b = rank(o);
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
