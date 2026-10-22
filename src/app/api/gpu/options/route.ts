import { NextResponse } from "next/server";
import { requireUser, unauthorized } from "@/lib/route-session";
import { packUsdCentsFromRate } from "@/lib/gpu/catalog";
import { TIERS } from "@/lib/pricing";
import { acceptedCoins } from "@/lib/gateway";
import { gpuBalances } from "@/lib/gpu/store";
import { statusWithBalance } from "@/lib/gpu/lifecycle";
import { gpuRentalsEnabled, liveMarketStatus } from "@/lib/gpu/provision";
import { listOfferedModels, clustersForModel } from "@/lib/offered-models";

/**
 * GET /api/gpu/options — everything the My-GPU modal renders in one call.
 * Same model list as the portal (offered models) and the same clusters per
 * model (clustersForModel) at the same live-priced rate (liveMarketStatus)
 * — the modal cannot quote different prices from the portal. A null
 * costHrUsd means no qualifying live price: the modal shows "Price
 * unavailable" and new packs cannot be bought. When no price exists,
 * `rentable` distinguishes what a paid balance CAN still do: true = a
 * rentable offer exists (unpriced offers are still rentable — a paid start
 * needs no sale quote), false = the search failed or nothing rentable is
 * listed, so no start is possible right now.
 */
export async function GET() {
  const user = await requireUser();
  if (!user) return unauthorized();

  const offered = await listOfferedModels();
  const models = await Promise.all(
    offered.map(async (m) => {
      const clusters = await Promise.all(
        clustersForModel(m).map(async (c) => {
          const { rateCents: cents, rentable } = await liveMarketStatus(c.id);
          return {
            id: c.id,
            gpuName: c.gpuName,
            numGpus: c.numGpus,
            gpuRamGb: c.gpuRamGb * c.numGpus, // total, as the portal shows
            /** Null = no qualifying live price ("Price unavailable"). */
            costHrUsd: cents === null ? null : cents / 100,
            estTokS: c.estTokS,
            note: c.note,
            /** Null alongside costHrUsd: new packs cannot be priced. */
            packs: cents === null ? null : TIERS.map((t) => ({
              hours: t.hours,
              discount: t.discount,
              usdCents: packUsdCentsFromRate(cents, t.hours),
            })),
            /**
             * True when a rentable offer exists (a paid balance can start its
             * instance even at costHrUsd null); false when nothing rentable
             * is listed or the search failed — no start is possible now.
             */
            rentable: cents === null ? rentable : true,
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
