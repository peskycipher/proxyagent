import { NextResponse } from "next/server";
import { requireUser, unauthorized } from "@/lib/route-session";
import { clusterView } from "@/lib/gpu/catalog";
import { quoteCluster } from "@/lib/gpu/provision";
import { clustersForModel, offeredModel } from "@/lib/offered-models";

/**
 * GET /api/gpu/clusters?model=<id> — the GPU clusters able to run a model,
 * priced from the LIVE vast.ai offer market.
 *
 * The catalog row decides WHICH clusters can run the model; the $/h is the
 * shared selector's picked offer's dph_total (×1.2 margin, no GPU-count
 * scaling) — the same source the purchase charge uses, so the price shown is
 * the price paid. When no qualifying priced offer exists or the search fails,
 * `rateCents` and `packs` are null and the client renders "Price unavailable";
 * there is deliberately NO catalog fallback. One vast search per cluster, in
 * parallel — this is the slow call the portal shows a spinner for.
 *
 * The row shape comes from `clusterView`, so this route cannot disagree with
 * the My-GPU modal about a number or its unit.
 */
export async function GET(req: Request) {
  const user = await requireUser();
  if (!user) return unauthorized();

  const modelId = new URL(req.url).searchParams.get("model") ?? "";
  const model = await offeredModel(modelId);
  if (!model) return NextResponse.json({ error: "unknown model" }, { status: 404 });

  const clusters = await Promise.all(
    clustersForModel(model).map(async (c) => clusterView(c, await quoteCluster(c.id))),
  );

  return NextResponse.json({ modelId, clusters });
}
