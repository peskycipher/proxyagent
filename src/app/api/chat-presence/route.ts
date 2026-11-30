import { NextResponse } from "next/server";
import { requireUser, unauthorized } from "@/lib/route-session";
import { openTick, openTickHold } from "@/lib/chat/chat-presence";
import { podControl } from "@/lib/pod/control";
import { dedicatedActive, gpuBalanceForUser } from "@/lib/gpu/lifecycle";
import { gpuControl } from "@/lib/gpu/control";

/**
 * Chat page presence heartbeat. The client POSTs every ~10s while /chat is
 * open; each call bills elapsed wall-clock seconds from users.open_billed_at
 * (server clock) and returns the live balance. A spent balance answers 402,
 * which the client treats as "redirect to /portal and stop heartbeating".
 *
 * While a dedicated instance is rented the semantics shift: uptime is what
 * costs (billed by the UserPodController clock), so the page-open clock is
 * only advanced (never debited), the rental's idle deadline is touched, and
 * the returned countdown is the GPU pack balance for that cluster.
 */
export async function POST() {
  const user = await requireUser();
  if (!user) return unauthorized();
  const userId = user.id;

  try {
    const dedicated = await dedicatedActive(userId);
    if (dedicated) {
      gpuControl.touch(userId);
      await openTickHold(userId, Date.now());
      const gpuBal = await gpuBalanceForUser(userId);
      return NextResponse.json({
        balanceSeconds: gpuBal,
        backend: {
          state: gpuBal > 0 ? "live" : "idle",
          detail: "your instance",
          notifType: "gpu_rental",
          at: Date.now(),
        },
      });
    }
    const balanceSeconds = await openTick(userId, Date.now());
    // Last-known backend instance state (vast.ai webhook-fed) so the chat box
    // stays linked to the running llama instance. null → UI hides the pill.
    const backend = await podControl().backendStatus();
    return NextResponse.json({ balanceSeconds, backend });
  } catch (err) {
    if (err instanceof Error && /insufficient/i.test(err.message)) {
      return NextResponse.json({ balanceSeconds: 0 }, { status: 402 });
    }
    throw err;
  }
}