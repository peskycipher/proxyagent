"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { jsonSafe } from "@/lib/error-body";

/**
 * Page-open metering: beats /api/chat-presence on mount and every 10s; the
 * server bills elapsed wall-clock seconds from its own DB clock. A 401
 * (sliding session expired) returns the user to login; a 402 (balance
 * spent) or zero balance stops the heartbeat and returns them to the
 * portal to buy time. A pagehide beacon covers closing the tab between
 * beats.
 */
export function usePresence({ onBalance }: { onBalance: (seconds: number | null) => void }) {
  const router = useRouter();

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const tick = async () => {
      if (document.visibilityState === "hidden") return; // catch-up cap covers it
      try {
        const res = await fetch("/api/chat-presence", { method: "POST" });
        const body = await jsonSafe<{ balanceSeconds?: number }>(res);
        if (res.status === 401) {
          // Sliding session expired (15 min of inactivity): back to login.
          stopped = true;
          clearInterval(timer);
          router.push("/login");
          return;
        }
        if (res.status === 402 || (typeof body.balanceSeconds === "number" && body.balanceSeconds === 0)) {
          stopped = true;
          clearInterval(timer);
          router.push("/portal");
          return;
        }
        if (typeof body.balanceSeconds === "number") onBalance(body.balanceSeconds);
      } catch {
        // transient network failure — the next tick retries
      }
    };
    void tick(); // immediate: seeds the server clock and redirects 0-balance users
    timer = setInterval(() => void tick(), 10_000);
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
