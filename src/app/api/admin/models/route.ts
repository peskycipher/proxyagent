import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { forbidden, requireAdmin, unauthorized } from "@/lib/route-session";
import { addOfferedModel, listOfferedModels } from "@/lib/offered-models";

/**
 * GET  /api/admin/models — the models offered in the portal select.
 * POST /api/admin/models — add one: {name, hfRepo, clusterIds}. `name` is what
 *      the portal select shows; `hfRepo` is the Hugging Face repo (owner/name);
 *      `clusterIds` are the GPU clusters able to run it.
 * Admin only (account_type = 'admin').
 */

/** 401 when signed out, 403 when signed in but not an admin. */
async function rejected(): Promise<Response> {
  return (await auth())?.user?.id ? forbidden() : unauthorized();
}

export async function GET() {
  if (!(await requireAdmin())) return rejected();
  return NextResponse.json({ models: await listOfferedModels() });
}

const num = z.number().finite();
const bodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  hfRepo: z.string().trim().regex(/^[^\s/]+\/[^\s/]+$/, "Hugging Face repo must look like owner/name"),
  // Run parameters captured from the README. The portal filters its GPU
  // search by these; no clusters are stored here.
  config: z.object({
    quant: z.string().max(32).optional(),
    mode: z.string().max(32).optional(),
    contextTokens: num.optional(),
    weightsGb: num.optional(),
    temperature: num.optional(),
    topK: num.optional(),
    topP: num.optional(),
    minP: num.optional(),
    presencePenalty: num.optional(),
    repetitionPenalty: num.optional(),
    toolsTemp: num.optional(),
    reasoningTokens: num.optional(),
    responseTokens: num.optional(),
  }).optional(),
});

export async function POST(req: Request) {
  if (!(await requireAdmin())) return rejected();
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid request" }, { status: 400 });
  try {
    return NextResponse.json(await addOfferedModel(parsed.data), { status: 201 });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
}
