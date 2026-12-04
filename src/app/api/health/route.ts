import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";

/**
 * Readiness probe for a deployment.
 *
 * One declared-table read proves the Worker can reach its database, and it also
 * runs the idempotent schema declaration on a fresh database, so a brand-new
 * environment needs no separate migration step before it serves traffic.
 *
 * The body is deliberately `{ ok: true }`: no version, no environment name, and
 * no error detail. A probe is reachable without a session, and a failure message
 * here would be an unauthenticated window into the deployment's internals.
 */
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await (await getDb()).get("SELECT 1 FROM users LIMIT 1");
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ ok: false }, { status: 503 });
  }
}
