"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { balanceState } from "@/lib/balance-state";
import { jsonSafe } from "@/lib/error-body";

/** Where a presence beat sends the user, or `null` to stay on the page. */
export function presenceRedirect(
  status: number,
  balanceSeconds: number | undefined,
): "/login" | "/portal" | null {
  // Sliding session expired (15 min of inactivity): back to login.
  if (status === 401) return "/login";
  // A spent account has nothing left to bill: buy time before chatting again.
  // The heartbeat itself never bills, so the balance in the body is the only
  // signal; no status code is spent-specific any more.
  if (balanceState(balanceSeconds) === "spent") return "/portal";
  return null;
}

/**
 * Open-page heartbeat: beats /api/chat-presence on mount and every 10s to
 * refresh the sliding session and read the server balance. It bills nothing —
 * billing is model time only (ADR-0001) — so an idle open tab is free. A beat
 * that ends the session or reads a spent balance stops the heartbeat and
 * sends the user to login or the portal.
 */
export function usePresence({ onBalance }: { onBalance: (seconds: number | null) => void }) {
  const router = useRouter();

  useEffect(() => {
    let stopped = false;
    const tick = async () => {
      if (stopped) return; // session ended: the interval is torn down on unmount
      // A tab the user has left must not keep the sliding session alive; the
      // heartbeat resumes when it is visible again.
      if (document.visibilityState === "hidden") return;
      try {
        const res = await fetch("/api/chat-presence", { method: "POST" });
        const body = await jsonSafe<{ balanceSeconds?: number }>(res);
        const leave = presenceRedirect(res.status, body.balanceSeconds);
        if (leave) {
          stopped = true;
          router.push(leave);
          return;
        }
        if (typeof body.balanceSeconds === "number") onBalance(body.balanceSeconds);
      } catch {
        // transient network failure — the next tick retries
      }
    };
    void tick(); // immediate: leaves spent accounts and refreshes the balance
    const timer = setInterval(() => void tick(), 10_000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [router, onBalance]);
}
