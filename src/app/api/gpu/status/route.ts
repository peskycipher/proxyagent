import { NextResponse } from "next/server";
import { requireUser, unauthorized } from "@/lib/route-session";
import { gpuControl } from "@/lib/gpu/control";

/**
 * GET /api/gpu/status — reconciles against vast (endpoint discovery, uptime
 * billing, idle/zero-balance destroy) and returns the current rental state.
 * The modal polls this while open; in production the DO alarm keeps the
 * clock even without polling.
 */
export async function GET() {
  const user = await requireUser();
  if (!user) return unauthorized();
  return NextResponse.json(await gpuControl.status(user.id));
}
