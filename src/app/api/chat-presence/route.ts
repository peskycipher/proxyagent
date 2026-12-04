import { NextResponse } from "next/server";
import { requireUser, unauthorized } from "@/lib/route-session";
import { balanceSeconds } from "@/lib/credits";

/**
 * Chat page presence: an authenticated balance read that also refreshes the
 * sliding session while /chat is open.
 *
 * It bills nothing. Billing is model time only (ADR-0001), so an open page
 * costs the user nothing, there is no clock to advance, and no window can be
 * billed twice. A spent balance still answers 200 with balanceSeconds 0; the
 * client decides where to send the user.
 */
export async function POST() {
  const user = await requireUser();
  if (!user) return unauthorized();
  return NextResponse.json({ balanceSeconds: await balanceSeconds(user.id) });
}
