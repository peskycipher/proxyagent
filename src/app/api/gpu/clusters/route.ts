import { NextResponse } from "next/server";
import { requireUser, unauthorized } from "@/lib/route-session";
import { CLUSTERS, SELL_MARKUP, rateUsdCents } from "@/lib/gpu/catalog";
import { TIERS } from "@/lib/pricing";
import { liveOfferPrice } from "@/lib/gpu/provision";
import { clustersForModel, offeredModel } from "@/lib/offered-models";

/**
 * GET /api/gpu/clusters?model=<id> — the GPU clusters able to run a model,
 * priced from the live vast.ai offer market.
 *
 * The catalog row (vast.sh's recommendation table) decides WHICH clusters can
 * run the model; the $/h is the cheapest rentable offer's dph_total right
 * now, plus the platform margin. A cluster with nothing rentable falls back
 * to the catalog estimate. One vast search per cluster, in parallel — this is
 * the slow call the portal shows a spinner for.
 */
export async function GET(req: Request) {
  const user = await requireUser();
  if (!user) return unauthorized();

  const modelId = new URL(req.url).searchParams.get("model") ?? "";
  const model = await offeredModel(modelId);
  if (!model) return NextResponse.json({ error: "unknown model" }, { status: 404 });

  const clusters = await Promise.all(
    clustersForModel(model).map(async (c) => {
      const live = await liveOfferPrice(c.id).catch(() => null);
      // Sell rate: live rent + margin when the market has an offer, else the
      // catalog estimate (already marked up by rateUsdCents).
      const rateCents = live === null ? rateUsdCents(c.id) : Math.round(live * 100 * SELL_MARKUP);
      return {
        id: c.id,
        gpuName: c.gpuName,
        numGpus: c.numGpus,
        gpuRamGb: c.gpuRamGb,
        vcpu: c.vcpu,
        hostRamGb: c.hostRamGb,
        estTokS: c.estTokS,
        note: c.note,
        rateHrUsd: rateCents / 100,
        /** True when the rate came from the catalog estimate, not a live offer. */
        estimated: live === null,
        tiers: TIERS.map((t) => ({
          hours: t.hours,
          discount: t.discount,
          cents: Math.floor((rateCents * t.hours * (10000 - Math.round(t.discount * 10000)) + 5000) / 10000),
        })),
      };
    }),
  );

  return NextResponse.json({ modelId, clusters });
}
