/**
 * Dedicated-instance provisioning via the vast.ai REST API — the server-side
 * port of ~/Projects/vast/vast.sh's rent flow (the Worker cannot run bash).
 *
 * Body shapes verified 2026-10-20 against `vastai … --curl` and the live
 * console API:
 * - offer search: POST /api/v0/bundles/ → {"offers": [...]}
 * - rent:         PUT  /api/v0/asks/{offerId}/ → {"new_contract": <id>}
 *                 (runtype string is the CLI's own, typo included — vast
 *                 accepts exactly what the CLI sends)
 * - status:       GET  /api/v0/instances/{id}/ → {"instances": {...}}
 * - destroy:      PUT  /api/v0/instances/{id}/ {"state":"destroyed"}
 *
 * POLICY differs from the shared pod (lib/vast.ts): dedicated instances are
 * disposable by design (weights re-download on demand), so destroy IS allowed
 * here — it is the idle/zero-balance teardown the user chose.
 */

import {
  DISK_GB,
  offerSearchBody,
  pickBestOffer,
  pickBestRentableOffer,
  sellRateCentsFromDph,
  type VastOffer,
} from "./catalog";
import { ONSTARTUP_SCRIPT } from "./onstartup-script";

const API_BASE = "https://console.vast.ai/api/v0";
const TEMPLATE_IMAGE = "vastai/llama-cpp";

export class VastProvisionError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "VastProvisionError";
  }
}

/** Dedicated rentals ride the platform account (user never needs a vast key). */
export function platformKey(): string {
  const key = process.env.VAST_API_KEY;
  if (!key) throw new Error("VAST_API_KEY not configured");
  return key;
}

export function gpuRentalsEnabled(): boolean {
  return !!process.env.VAST_API_KEY;
}

async function vast(path: string, method: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${platformKey()}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new VastProvisionError(`vast ${method} ${path}: ${res.status} ${text.slice(0, 300)}`, res.status);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new VastProvisionError(`vast ${method} ${path}: non-JSON response`, res.status);
  }
}

/**
 * Rentable offers for a cluster, cached PER ISOLATE.
 *
 * The vast console API allows roughly one request per second PER ACCOUNT,
 * and it is shared by live pricing (portal + modal), pickBestOffer, and the
 * reconciles. Twelve parallel searches from one model select would throttle
 * the whole account, so offers are cached — but this Map lives in one
 * isolate's memory: the cap (MAX_CONCURRENT) and the 60s TTL bound ONE
 * isolate. N concurrent isolates still make N× the calls; account-wide
 * rate control would need a Durable Object. At this service's load that is
 * a real improvement (12 → 2 searches per select), not a guarantee.
 */
const OFFER_TTL_MS = 60_000;
const MAX_CONCURRENT = 2;
const offersCache = new Map<string, { at: number; offers: VastOffer[] | Promise<VastOffer[]> }>();

export async function searchOffers(clusterId: string): Promise<VastOffer[]> {
  const hit = offersCache.get(clusterId);
  if (hit && hit.offers instanceof Promise) return hit.offers;
  if (hit && Date.now() - hit.at < OFFER_TTL_MS) return hit.offers as VastOffer[];

  // Throttle and dedupe: at most MAX_CONCURRENT searches in flight; a
  // concurrent caller for the same cluster awaits the same promise.
  const p = (async () => {
    while (inFlight >= MAX_CONCURRENT) await new Promise((r) => setTimeout(r, 250));
    inFlight++;
    try {
      const body = (await vast("/bundles/", "POST", offerSearchBody(clusterId))) as {
        offers?: Array<VastOffer & { dph_total?: number | null }>;
      };
      return (body.offers ?? []).map((o) => ({ ...o, dphTotal: o.dph_total ?? null }));
    } finally {
      inFlight--;
    }
  })();
  offersCache.set(clusterId, { at: Date.now(), offers: p });
  const offers = await p;
  offersCache.set(clusterId, { at: Date.now(), offers });
  return offers;
}
let inFlight = 0;

/**
 * Pick the offer to rent from the live market using the shared selector
 * (catalog.pickBestOffer). Throws when the search itself fails; null when
 * the market has no qualifying priced offer right now — callers decide how
 * that is represented (unavailable for quotes, an error for rentals). One
 * selection for EVERYTHING the offer decides: the rate shown, the charge
 * taken and the instance rented can never name different offers.
 */
export async function selectLiveOffer(clusterId: string): Promise<VastOffer | null> {
  return pickBestOffer(await searchOffers(clusterId));
}

/**
 * The rental FALLBACK selector: the best rentable offer even when it lacks a
 * valid price. A paid-balance start does not need a sale quote — the paid
 * seconds are the charge (slice 03 mini-req 3, review r2 MEDIUM). Same
 * ranking as the priced selector; throws on search failure, null when
 * nothing rentable exists.
 */
export async function selectRentableOffer(clusterId: string): Promise<VastOffer | null> {
  return pickBestRentableOffer(await searchOffers(clusterId));
}

/**
 * THE per-GPU rate source: the selected offer's live dph_total plus the
 * platform margin (sellRateCentsFromDph — ×1.2 applied directly to
 * dph_total, never scaled by the cluster GPU count), in whole USD cents.
 * Returns null when no qualifying priced offer exists or the search fails —
 * callers MUST represent that as unreachable/unavailable pricing, never a
 * catalog estimate. One source for the price the portal shows, the price
 * the My-GPU modal shows and the price a purchase charges
 * (/api/gpu/clusters, /api/gpu/options and createPurchase all call this).
 */
export async function selectedOfferRateCents(clusterId: string): Promise<number | null> {
  try {
    const best = await selectLiveOffer(clusterId);
    if (!best || best.dphTotal == null) return null;
    return sellRateCentsFromDph(best.dphTotal);
  } catch {
    return null; // search failure is the same "unavailable" state, never an estimate
  }
}

export interface LiveMarketStatus {
  /** Pack rate in USD cents, null when no qualifying priced offer or search failure. */
  rateCents: number | null;
  /**
   * True when the search succeeded and at least one rentable offer exists —
   * an already-paid start CAN rent now even when rateCents is null (unpriced
   * offers are rentable; false means a start genuinely cannot rent and the
   * UI copy must not promise one).
   */
  rentable: boolean;
}

/**
 * One read of the live market answering BOTH quote questions: is there a
 * price for a new pack, and is there an instance for a paid start.
 * Quotes/charges use the priced selection only (fail-closed, no estimate);
 * `rentable` distinguishes "rentable but unpriced" from "nothing to rent /
 * search failed" (search failure also reports rentable: false — unknown
 * market, no promise of a start).
 */
export async function liveMarketStatus(clusterId: string): Promise<LiveMarketStatus> {
  try {
    const offers = await searchOffers(clusterId);
    const priced = pickBestOffer(offers);
    return {
      rateCents:
        priced && priced.dphTotal != null ? sellRateCentsFromDph(priced.dphTotal) : null,
      rentable: pickBestRentableOffer(offers) !== null,
    };
  } catch {
    return { rateCents: null, rentable: false };
  }
}

export interface InstanceInfo {
  curState: string;
  publicIp: string | null;
  /** Host port mapped to the container's 8080/tcp (Strata/llama serve port). */
  servePort: number | null;
}

/**
 * Create the instance renting the best offer for the cluster. Returns the
 * instance (contract) id. The per-instance API_KEY guards the public
 * ip:port endpoint — it is baked into the onstart script as an export as
 * well as sent in env, because the create API's env map has been observed
 * empty in the CLI's own --curl output.
 */
/**
 * Create the instance renting the best offer for the cluster. Returns the
 * instance (contract) id. The per-instance API_KEY guards the public
 * ip:port endpoint — it is baked into the onstart script as an export as
 * well as sent in env, because the create API's env map has been observed
 * empty in the CLI's own --curl output.
 *
 * `hfRepo`/`modelName`/`modelFiles` come from the offered_models row so an
 * admin-added model deploys ITS weights and serves ITS name. The shell
 * script interpolates them into aria2c and Strata's --alias.
 */
export async function createInstance(
  clusterId: string,
  apiKey: string,
  userId: string,
  opts?: { hfRepo?: string | null; modelName?: string | null; modelFiles?: string[] },
): Promise<number> {
  // The rental rents the SAME offer the rate source priced when the market
  // has one (selectLiveOffer). A rentable-but-unpriced offer is still
  // rentable: an already-paid start does not need a sale quote — the paid
  // seconds ARE the charge (slice 03 mini-req 3; review r2 MEDIUM), so the
  // priced selector's null falls back to the best rentable offer. Search
  // failure or no rentable offer still throws — no start is possible.
  const best = (await selectLiveOffer(clusterId)) ?? (await selectRentableOffer(clusterId));
  if (!best) throw new VastProvisionError(`no rentable offers for ${clusterId}`, 404);
  const perModel = opts?.hfRepo
    ? `export HF_REPO=${JSON.stringify(opts.hfRepo)} MODEL_NAME=${JSON.stringify(opts.modelName ?? opts.hfRepo)} MODEL_FILES=${JSON.stringify((opts.modelFiles ?? []).join(" "))}\n`
    : "";
  const res = (await vast(`/asks/${best.id}/`, "PUT", {
    client_id: "me",
    image: TEMPLATE_IMAGE,
    env: { API_KEY: apiKey },
    price: null,
    disk: DISK_GB * 1.0,
    label: `proxyagent-${userId.slice(0, 24)}`,
    extra: null,
    onstart: `export API_KEY=${JSON.stringify(apiKey)}\n${perModel}${ONSTARTUP_SCRIPT}\n`,
    image_login: null,
    python_utf8: false,
    lang_utf8: false,
    use_jupyter_lab: false,
    jupyter_dir: null,
    force: false,
    cancel_unavail: false,
    template_hash_id: null,
    user: null,
    runtype: "ssh_direc ssh_proxy",
  })) as { new_contract?: number; instance_id?: number; error?: string };
  const id = res.new_contract ?? res.instance_id;
  if (!id) throw new VastProvisionError(`create failed: ${res.error ?? JSON.stringify(res).slice(0, 200)}`, 502);
  return id;
}


/**
 * Filenames of a repo's GGUF weights (mmproj excluded), optionally narrowed
 * to one quant. Used to build the onstart download list for admin-added
 * models; empty on any lookup failure (the onstart script then falls back
 * to its built-in defaults).
 */
export async function weightFilesForRepo(hfRepo: string, quant?: string | null): Promise<string[]> {
  try {
    const res = await fetch(`https://huggingface.co/api/models/${hfRepo}`, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) return [];
    const body = (await res.json()) as { siblings?: Array<{ rfilename: string }> };
    const { weightFiles } = await import("./analyze");
    return weightFiles(body.siblings ?? [], quant ?? null);
  } catch {
    return [];
  }
}

export async function getInstance(instanceId: number): Promise<InstanceInfo> {
  const body = (await vast(`/instances/${instanceId}/`, "GET")) as {
    instances?: {
      cur_state?: string;
      public_ipaddr?: string | null;
      ports?: Record<string, Array<{ HostPort?: number }>>;
    };
  };
  const ins = body.instances ?? {};
  const mapping = ins.ports?.["8080/tcp"]?.[0];
  return {
    curState: ins.cur_state ?? "unknown",
    publicIp: ins.public_ipaddr ?? null,
    servePort: mapping?.HostPort ?? null,
  };
}

/** Full teardown — weights and volume go with it (the chosen idle policy). */
export async function destroyInstance(instanceId: number): Promise<void> {
  await vast(`/instances/${instanceId}/`, "PUT", { state: "destroyed" });
}

/** Health of the user's instance endpoint (Strata/llama-server /health). */
export async function instanceHealthy(endpoint: string, apiKey: string): Promise<boolean> {
  try {
    const res = await fetch(`http://${endpoint}/health`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}
