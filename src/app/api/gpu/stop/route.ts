import { NextResponse } from "next/server";
import { requireUser, unauthorized } from "@/lib/route-session";
import { gpuControl } from "@/lib/gpu/control";
import { track } from "@/lib/telemetry";

/** POST /api/gpu/stop — destroy the user's instance now (unspent pack time stays banked). */
export async function POST() {
  const user = await requireUser();
  if (!user) return unauthorized();
  track("gpu.stop", { "app.user.id": user.id });
  return NextResponse.json(await gpuControl.stop(user.id));
}
