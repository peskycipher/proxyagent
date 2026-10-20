import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { getUserById } from "@/lib/users";
import { balanceSeconds } from "@/lib/credits";
import { acceptedCoins } from "@/lib/gateway";
import { TIERS, priceUsdCents } from "@/lib/pricing";
import { CLUSTERS, MODELS, packUsdCents } from "@/lib/gpu/catalog";
import { listPurchases } from "@/lib/purchases";
import type { ModelOption } from "@/components/payment/purchase-card";
import PortalClient from "./portal-client";

export const dynamic = "force-dynamic";

/**
 * "Model to run" options for the purchase card. The shared pod stays the
 * default (classic pricing, first option); each dedicated catalog model
 * resolves to vast.sh's recommendation for it — the "optimal" cluster row,
 * priced at that GPU's instance rate (the per-GPU pack billing decision).
 * A different cluster for the same model is pickable in Chat → My GPU.
 */
function modelOptions(): ModelOption[] {
  const dedicated = MODELS.filter((m) => m.clusters.length > 0).map((m) => {
    const options = CLUSTERS.filter((c) => m.clusters.includes(c.id));
    const rec = options.find((c) => c.note.startsWith("optimal")) ?? options[0];
    return {
      id: m.id,
      name: m.name,
      clusterId: rec.id,
      clusterLabel: `${rec.gpuName} × ${rec.numGpus}`,
      tiers: TIERS.map((t) => ({ hours: t.hours, discount: t.discount, cents: packUsdCents(rec.id, t.hours) })),
    };
  });
  return [{ id: "shared", name: "Shared pod (classic pricing)" }, ...dedicated];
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
      models={modelOptions()}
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
