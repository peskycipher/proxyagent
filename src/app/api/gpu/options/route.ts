import { NextResponse } from "next/server";
import { requireUser, unauthorized } from "@/lib/route-session";
import { packUsdCentsFromRate } from "@/lib/gpu/catalog";
import { TIERS } from "@/lib/pricing";
import { acceptedCoins } from "@/lib/gateway";
import { gpuBalances } from "@/lib/gpu/store";
import { statusWithBalance } from "@/lib/gpu/lifecycle";
import { gpuRentalsEnabled } from "@/lib/gpu/provision";
import { listOfferedModels, clustersForModel } from "@/lib/offered-models";
import { liveRateCents } from "@/lib/gpu/provision";

/**
 * GET /api/gpu/options — everything the My-GPU modal renders in one call.
 * Same model list as the portal (offered models) and the same clusters per
 * model (clustersForModel) at the same live-priced rate (liveRateCents) —
 * the modal cannot quote different prices from the portal.
 */
export async function GET() {
  const user = await requireUser();
  if (!user) return unauthorized();

  const offered = await listOfferedModels();
  const models = await Promise.all(
    offered.map(async (m) => {
      const clusters = await Promise.all(
        clustersForModel(m).map(async (c) => {
          const rate = await liveRateCents(c.id);
          return {
            id: c.id,
            gpuName: c.gpuName,
            numGpus: c.numGpus,
            gpuRamGb: c.gpuRamGb * c.numGpus, // total, as the portal shows
            costHrUsd: rate.cents / 100,
            estTokS: c.estTokS,
            note: c.note,
            packs: TIERS.map((t) => ({
              hours: t.hours,
              discount: t.discount,
              usdCents: packUsdCentsFromRate(rate.cents, t.hours),
            })),
          };
        }),
      );
      return { id: m.id, name: m.name, clusters };
    }),
  );

  const [balances, pod] = await Promise.all([
    gpuBalances(user.id),
    statusWithBalance(user.id), // DB-only read — no vast round-trip on modal open
  ]);
  return NextResponse.json({
    enabled: gpuRentalsEnabled(),
    models,
    balances,
    pod,
    coins: acceptedCoins(),
  });
}
