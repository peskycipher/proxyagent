import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { getDb } from "@/lib/db";
import { MODELS } from "@/lib/gpu/catalog";
import { clusterChoices, listOfferedModels, type OfferedModel } from "@/lib/offered-models";
import AdminClient from "./admin-client";

export const dynamic = "force-dynamic";

/**
 * /admin — manage the models offered in the portal's "Model to run" select.
 * Admin only: anyone else is sent to the portal, signed-out users to login.
 */
export default async function AdminPage() {
  const session = await auth();
  if (!session?.user?.id) redirect("/login?next=/admin");
  const row = await (await getDb()).get<{ account_type: string }>(
    "SELECT account_type FROM users WHERE id = ?",
    session.user.id,
  );
  if (row?.account_type !== "admin") redirect("/portal");

  const models: OfferedModel[] = await listOfferedModels();
  return (
    <AdminClient
      models={models}
      catalogModels={MODELS.map((m) => ({ id: m.id, name: m.name }))}
      clusters={clusterChoices()}
    />
  );
}
