import { NextResponse } from "next/server";
import { requireUser, unauthorized } from "@/lib/route-session";
import { acceptedCoins } from "@/lib/gateway";
import { gpuBalances } from "@/lib/gpu/store";
import { statusWithBalance } from "@/lib/gpu/lifecycle";
import { gpuRentalsEnabled, quoteCluster } from "@/lib/gpu/provision";
import { clusterView } from "@/lib/gpu/catalog";
import { listOfferedModels, clustersForModel } from "@/lib/offered-models";

/**
 * GET /api/gpu/options — everything the My-GPU modal renders in one call.
 * Same model list as the portal (offered models) and the same clusters per
 * model (clustersForModel) from the same quote (quoteCluster) — the modal
 * cannot quote different prices from the portal, and both use the same
 * `clusterView` row. A null `rateCents` means no qualifying live price: the
 * modal shows "Price unavailable" and new packs cannot be bought. When no
 * price exists,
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
    offered.map(async (m) => ({
      id: m.id,
      name: m.name,
      // Same projection the portal renders, so a number cannot differ between
      // the two screens or carry a different unit.
      clusters: await Promise.all(
        clustersForModel(m).map(async (c) => clusterView(c, await quoteCluster(c.id))),
      ),
    })),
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
