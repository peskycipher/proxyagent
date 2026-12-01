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
  if (status === 402 || balanceState(balanceSeconds) === "spent") return "/portal";
  return null;
}

/**
 * Page-open metering: beats /api/chat-presence on mount and every 10s; the
 * server bills elapsed wall-clock seconds from its own DB clock. A beat that
 * ends the session (see `presenceRedirect`) stops the heartbeat and sends the
 * user to login or the portal to buy time. A pagehide beacon covers closing
 * the tab between beats.
 */
export function usePresence({ onBalance }: { onBalance: (seconds: number | null) => void }) {
  const router = useRouter();

  useEffect(() => {
    let stopped = false;
    const tick = async () => {
      if (stopped) return; // session ended: the interval is torn down on unmount
      if (document.visibilityState === "hidden") return; // catch-up cap covers it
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
    void tick(); // immediate: seeds the server clock and leaves spent accounts
    const timer = setInterval(() => void tick(), 10_000);
    const onUnload = () => {
      if (!stopped) navigator.sendBeacon?.("/api/chat-presence");
    };
    window.addEventListener("pagehide", onUnload);
    return () => {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener("pagehide", onUnload);
    };
  }, [router, onBalance]);
}
