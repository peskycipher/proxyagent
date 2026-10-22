import { NextResponse } from "next/server";
import { requireUser, unauthorized } from "@/lib/route-session";
import { CLUSTERS, packUsdCentsFromRate } from "@/lib/gpu/catalog";
import { TIERS } from "@/lib/pricing";
import { selectedOfferRateCents } from "@/lib/gpu/provision";
import { clustersForModel, offeredModel } from "@/lib/offered-models";

/**
 * GET /api/gpu/clusters?model=<id> — the GPU clusters able to run a model,
 * priced from the LIVE vast.ai offer market.
 *
 * The catalog row (vast.sh's recommendation table) decides WHICH clusters can
 * run the model; the $/h is the shared selector's picked offer's dph_total
 * (×1.2 margin, no GPU-count scaling) — the same source the purchase charge
 * uses, so the price shown is the price paid. When no qualifying priced
 * offer exists or the search fails, rateHrUsd and tiers are null and the
 * client renders "Price unavailable" — there is deliberately NO catalog
 * fallback. One vast search per cluster, in parallel — this is the slow
 * call the portal shows a spinner for.
 */
export async function GET(req: Request) {
  const user = await requireUser();
  if (!user) return unauthorized();

  const modelId = new URL(req.url).searchParams.get("model") ?? "";
  const model = await offeredModel(modelId);
  if (!model) return NextResponse.json({ error: "unknown model" }, { status: 404 });

  const clusters = await Promise.all(
    clustersForModel(model).map(async (c) => {
      // One rate source with the purchase charge (selectedOfferRateCents),
      // so the price shown is the price paid.
      const cents = await selectedOfferRateCents(c.id);
      return {
        id: c.id,
        gpuName: c.gpuName,
        numGpus: c.numGpus,
        gpuRamGb: c.gpuRamGb,
        vcpu: c.vcpu,
        hostRamGb: c.hostRamGb,
        estTokS: c.estTokS,
        note: c.note,
        /** Null = no qualifying live price ("Price unavailable"). */
        rateHrUsd: cents === null ? null : cents / 100,
        /** Null alongside rateHrUsd: the per-GPU time blocks are unpriced. */
        tiers: cents === null ? null : TIERS.map((t) => ({
          hours: t.hours,
          discount: t.discount,
          cents: packUsdCentsFromRate(cents, t.hours),
        })),
      };
    }),
  );

  return NextResponse.json({ modelId, clusters });
}
