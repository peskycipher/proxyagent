import { NextResponse } from "next/server";
import { z } from "zod";
import { forbidden, requireAdmin } from "@/lib/route-session";
import { removeOfferedModel, updateOfferedModel } from "@/lib/offered-models";

const patchSchema = z.object({
  name: z.string().trim().min(1).max(200),
  hfRepo: z.string().trim().regex(/^[^\s/]+\/[^\s/]+$/),
  clusterIds: z.array(z.string().regex(/^[a-z0-9]{3,32}$/)).min(1).max(64).optional(),
});

/** PATCH /api/admin/models/:id — edit an added model's name, repo, or clusters. */
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!(await requireAdmin())) return forbidden();
  const { id } = await ctx.params;
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid request" }, { status: 400 });
  try {
    return NextResponse.json(await updateOfferedModel(id, parsed.data));
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
}

/** DELETE /api/admin/models/:id — remove an added model. The built-in cannot go. */
export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!(await requireAdmin())) return forbidden();
  const { id } = await ctx.params;
  const removed = await removeOfferedModel(id);
  if (!removed) return NextResponse.json({ error: "cannot remove that model" }, { status: 400 });
  return NextResponse.json({ removed: id });
}
