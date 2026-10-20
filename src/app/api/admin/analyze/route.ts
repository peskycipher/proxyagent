import { NextResponse } from "next/server";
import { z } from "zod";
import { forbidden, requireAdmin } from "@/lib/route-session";
import { analyzeRepo } from "@/lib/gpu/analyze";

/**
 * POST /api/admin/analyze {repo} — read a Hugging Face model's README and
 * return its recommended serve config plus GPU clusters sized for a 256K
 * context. Admin only; the form shows the result for the user to confirm.
 */
const bodySchema = z.object({ repo: z.string().trim().regex(/^[^/\s]+\/[^/\s]+$/) });

export async function POST(req: Request) {
  if (!(await requireAdmin())) return forbidden();
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "repo must look like owner/name" }, { status: 400 });
  try {
    return NextResponse.json(await analyzeRepo(parsed.data.repo));
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
