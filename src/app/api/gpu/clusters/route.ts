import { NextResponse } from "next/server";
import { requireUser, unauthorized } from "@/lib/route-session";
import { CLUSTERS, packUsdCentsFromRate } from "@/lib/gpu/catalog";
import { TIERS } from "@/lib/pricing";
import { liveRateCents } from "@/lib/gpu/provision";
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
      // One rate source with the purchase charge (liveRateCents), so the
      // price shown is the price paid.
      const rate = await liveRateCents(c.id);
      return {
        id: c.id,
        gpuName: c.gpuName,
        numGpus: c.numGpus,
        gpuRamGb: c.gpuRamGb,
        vcpu: c.vcpu,
        hostRamGb: c.hostRamGb,
        estTokS: c.estTokS,
        note: c.note,
        rateHrUsd: rate.cents / 100,
        /** True when the rate came from the catalog estimate, not a live offer. */
        estimated: rate.estimated,
        tiers: TIERS.map((t) => ({
          hours: t.hours,
          discount: t.discount,
          cents: packUsdCentsFromRate(rate.cents, t.hours),
        })),
      };
    }),
  );

  return NextResponse.json({ modelId, clusters });
}
