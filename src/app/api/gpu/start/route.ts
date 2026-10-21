import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUser, unauthorized } from "@/lib/route-session";
import { gpuControl } from "@/lib/gpu/control";
import { clusterById } from "@/lib/gpu/catalog";
import { gpuRentalsEnabled } from "@/lib/gpu/provision";
import { track } from "@/lib/telemetry";

const bodySchema = z.object({
  clusterId: z.string().regex(/^[a-z0-9]{3,32}$/),
  // Which offered model to deploy and serve (defaults to a cluster match).
  modelId: z.string().regex(/^[a-z0-9._-]{4,64}$/).optional(),
});

/**
 * POST /api/gpu/start {clusterId} — rent the user their own vast.ai instance
 * for the chosen cluster (vast.sh's flow server-side: pick best offer →
 * create with the Strata onstart script). Requires a paid pack for that
 * cluster. Serialized per user through the UserPodController actor.
 */
export async function POST(req: Request) {
  const user = await requireUser();
  if (!user) return unauthorized();
  if (!gpuRentalsEnabled()) {
    return NextResponse.json({ error: "GPU rentals are not enabled" }, { status: 503 });
  }
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid request" }, { status: 400 });
  const { clusterId, modelId } = parsed.data;
  if (!clusterById(clusterId)) return NextResponse.json({ error: "unknown cluster" }, { status: 400 });

  const result = await gpuControl.start(user.id, clusterId, modelId);
  if (!result.ok) {
    track("gpu.start_rejected", { "app.user.id": user.id, "app.gpu.cluster": clusterId, "app.gpu.reason": result.error.slice(0, 120) });
    return NextResponse.json({ error: result.error }, { status: 402 });
  }
  track("gpu.start", { "app.user.id": user.id, "app.gpu.cluster": clusterId });
  return NextResponse.json(result.status);
}
