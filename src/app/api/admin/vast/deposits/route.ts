import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { forbidden, requireAdmin, unauthorized } from "@/lib/route-session";
import { logDepositRecon, reconcileDeposits } from "@/lib/gpu/invoices";

/**
 * GET /api/admin/vast/deposits?days=30 — crypto-deposit reconciliation for
 * the platform vast account (READ-ONLY): the /api/v1/invoices service rows
 * for the crypto processors (bitpay / coinbase / crypto.com) in the window,
 * plus totals and a per-service breakdown. Evidence for "did the manual
 * console deposit actually land" — matching it against the deposit the
 * operator deliberately sized is the human step; nothing here mutates or
 * initiates payments (owner decision, slice OPR.99.0.2.2).
 *
 * Admin only (account_type = 'admin').
 */

/** 401 when signed out, 403 when signed in but not an admin. */
async function rejected(): Promise<Response> {
  return (await auth())?.user?.id ? forbidden() : unauthorized();
}

export async function GET(req: Request) {
  if (!(await requireAdmin())) return rejected();
  const days = Number(new URL(req.url).searchParams.get("days"));
  if (!Number.isFinite(days) || days < 1 || days > 365) {
    return NextResponse.json({ error: "invalid days (1..365)" }, { status: 400 });
  }
  const sinceSec = Math.floor(Date.now() / 1000 - days * 86400);
  try {
    const report = await reconcileDeposits(sinceSec);
    logDepositRecon(report);
    return NextResponse.json(report);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}