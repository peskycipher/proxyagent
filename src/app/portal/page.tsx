import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { getUserById } from "@/lib/users";
import { balanceSeconds } from "@/lib/credits";
import { acceptedCoins } from "@/lib/gateway";
import { TIERS, priceUsdCents } from "@/lib/pricing";
import { CLUSTERS, MODELS, packUsdCents, rateUsdCents } from "@/lib/gpu/catalog";
import { listPurchases } from "@/lib/purchases";
import PortalClient, { type PortalModel } from "./portal-client";

export const dynamic = "force-dynamic";

/**
 * Models from the vast.sh script (the GPU catalog) for the portal's "Model to
 * run" select. Each carries the clusters able to run it — vast.sh's computed
 * recommendation table — with pack prices at the GPU instance rate + the
 * platform margin (packUsdCents). Picking a cluster client-side swaps the
 * time blocks; the purchase is tagged with that cluster_id.
 */
function portalModels(): PortalModel[] {
  return MODELS.filter((m) => m.clusters.length > 0).map((m) => ({
    id: m.id,
    name: m.name,
    clusters: CLUSTERS.filter((c) => m.clusters.includes(c.id)).map((c) => ({
      id: c.id,
      gpuName: c.gpuName,
      numGpus: c.numGpus,
      gpuRamGb: c.gpuRamGb,
      vcpu: c.vcpu,
      hostRamGb: c.hostRamGb,
      estTokS: c.estTokS,
      note: c.note,
      rateHrUsd: rateUsdCents(c.id) / 100,
      tiers: TIERS.map((t) => ({ hours: t.hours, discount: t.discount, cents: packUsdCents(c.id, t.hours) })),
    })),
  }));
}

export default async function Portal() {
  const session = await auth();
  if (!session?.user?.id) redirect("/login?next=/portal");
  const user = (await getUserById(session.user.id))!;
  const purchases = await listPurchases(user.id);

  return (
    <PortalClient
      email={user.email}
      balanceSeconds={await balanceSeconds(user.id)}
      tiers={TIERS.map((t) => ({ hours: t.hours, discount: t.discount, cents: priceUsdCents(t.hours) }))}
      coins={acceptedCoins()}
      models={portalModels()}
      purchases={purchases.map((p) => ({
        id: p.id,
        coin: p.coin,
        seconds: p.seconds,
        amountUsdCents: p.amount_usd_cents,
        status: p.status,
        createdAt: p.created_at,
        clusterId: p.cluster_id,
      }))}
    />
  );
}
