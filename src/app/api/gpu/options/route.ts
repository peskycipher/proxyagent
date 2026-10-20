import { NextResponse } from "next/server";
import { requireUser, unauthorized } from "@/lib/route-session";
import { CLUSTERS, MODELS, packUsdCents, rateUsdCents } from "@/lib/gpu/catalog";
import { TIERS } from "@/lib/pricing";
import { acceptedCoins } from "@/lib/gateway";
import { gpuBalances } from "@/lib/gpu/store";
import { statusWithBalance } from "@/lib/gpu/lifecycle";
import { gpuRentalsEnabled } from "@/lib/gpu/provision";

/**
 * GET /api/gpu/options — everything the My-GPU modal renders in one call:
 * models, the recommended GPU clusters for each (with per-cluster pack
 * prices at that instance's $/h rate), the user's pack balances, and the
 * current rental status.
 */
export async function GET() {
  const user = await requireUser();
  if (!user) return unauthorized();

  const [balances, pod] = await Promise.all([
    gpuBalances(user.id),
    statusWithBalance(user.id), // DB-only read — no vast round-trip on modal open
  ]);
  return NextResponse.json({
    enabled: gpuRentalsEnabled(),
    models: MODELS,
    clusters: CLUSTERS.map((c) => ({
      ...c,
      sellRateUsdCentsHr: rateUsdCents(c.id),
      packs: TIERS.map((t) => ({
        hours: t.hours,
        discount: t.discount,
        usdCents: packUsdCents(c.id, t.hours),
      })),
    })),
    balances,
    pod,
    coins: acceptedCoins(),
  });
}
