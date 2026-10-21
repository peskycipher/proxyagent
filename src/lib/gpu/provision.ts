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

import { DISK_GB, offerSearchBody, pickBestOffer, rateUsdCents, SELL_MARKUP, type VastOffer } from "./catalog";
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
function platformKey(): string {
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

/** Rentable offers for a cluster, best first (see catalog.pickBestOffer). */
export async function searchOffers(clusterId: string): Promise<VastOffer[]> {
  const body = (await vast("/bundles/", "POST", offerSearchBody(clusterId))) as {
    offers?: Array<VastOffer & { dph_total?: number | null }>;
  };
  return (body.offers ?? []).map((o) => ({ ...o, dphTotal: o.dph_total ?? null }));
}

/**
 * Live rent for a cluster: the cheapest rentable offer's dollars/hour
 * (vast's dph_total — GPU plus the disk the rental allocates), or null when
 * nothing is rentable right now. The catalog's costHrUsd is only an
 * estimate; this is what an instance would actually cost.
 */
export async function liveOfferPrice(clusterId: string): Promise<number | null> {
  const priced = (await searchOffers(clusterId))
    .map((o) => o.dphTotal)
    .filter((p): p is number => typeof p === "number" && p > 0);
  return priced.length ? Math.min(...priced) : null;
}

/**
 * The sell rate for a cluster in whole USD cents per hour: the cheapest
 * live rentable offer plus the platform margin, falling back to the catalog
 * estimate (already marked up) when the market has nothing or the search
 * fails. ONE source for both the price the portal shows and the price a
 * purchase charges — /api/gpu/clusters and createPurchase both call this.
 */
export async function liveRateCents(clusterId: string): Promise<{ cents: number; estimated: boolean }> {
  const live = await liveOfferPrice(clusterId).catch(() => null);
  return live === null
    ? { cents: rateUsdCents(clusterId), estimated: true }
    : { cents: Math.round(live * 100 * SELL_MARKUP), estimated: false };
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
export async function createInstance(clusterId: string, apiKey: string, userId: string): Promise<number> {
  const best = pickBestOffer(await searchOffers(clusterId));
  if (!best) throw new VastProvisionError(`no rentable offers for ${clusterId}`, 404);
  const res = (await vast(`/asks/${best.id}/`, "PUT", {
    client_id: "me",
    image: TEMPLATE_IMAGE,
    env: { API_KEY: apiKey },
    price: null,
    disk: DISK_GB * 1.0,
    label: `proxyagent-${userId.slice(0, 24)}`,
    extra: null,
    onstart: `export API_KEY=${JSON.stringify(apiKey)}\n${ONSTARTUP_SCRIPT}\n`,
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
