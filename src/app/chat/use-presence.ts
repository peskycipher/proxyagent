"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { jsonSafe } from "@/lib/error-body";
import type { BackendEvent } from "@/lib/vast-events";

/**
 * Page-open metering: beats /api/chat-presence on mount and every 10s; the
 * server bills elapsed wall-clock seconds from its own DB clock. A 401
 * (sliding session expired) returns the user to login; a 402 (balance
 * spent) or zero balance stops the heartbeat and returns them to the
 * portal to buy time. A pagehide beacon covers closing the tab between
 * beats. Also holds the backend instance pill state fed by the webhook.
 *
 * Independently owned per the refactor spec: `onBalance` feeds the shared
 * balance, the redirects stay inside the effect so the metering keeps
 * running for whoever is left, and nothing else in the page beats this
 * endpoint.
 */
export function usePresence({ onBalance }: { onBalance: (seconds: number | null) => void }) {
  const router = useRouter();
  /** Backend instance pill, fed by vast.ai webhook events via /api/chat-presence. */
  const [backend, setBackend] = useState<BackendEvent | null>(null);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    const tick = async () => {
      if (document.visibilityState === "hidden") return; // catch-up cap covers it
      try {
        const res = await fetch("/api/chat-presence", { method: "POST" });
        const body = await jsonSafe<{ balanceSeconds?: number; backend?: BackendEvent | null }>(res);
        if (res.status === 401) {
          // Sliding session expired (15 min of inactivity): back to login.
          stopped = true;
          if (timer) clearInterval(timer);
          router.push("/login");
          return;
        }
        if (res.status === 402 || (typeof body.balanceSeconds === "number" && body.balanceSeconds === 0)) {
          stopped = true;
          if (timer) clearInterval(timer);
          router.push("/portal");
          return;
        }
        if (typeof body.balanceSeconds === "number") onBalance(body.balanceSeconds);
        if (body.backend) setBackend(body.backend);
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
      if (timer) clearInterval(timer);
      window.removeEventListener("pagehide", onUnload);
    };
  }, [router, onBalance]);

  return { backend };
}