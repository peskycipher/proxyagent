import { getCloudflareContext } from "@opennextjs/cloudflare";
import { ensurePodUp, ensureLlamaHealthy } from "@/lib/pod";
import { podControl } from "@/lib/pod/control";
import { llamaBase } from "@/lib/vast";
import { hasSharedLifecycle } from "@/lib/provider";
import { track } from "@/lib/telemetry";

function llamaHeaders(): Record<string, string> {
  return {
    "content-type": "application/json",
    ...(process.env.LLAMA_API_KEY ? { Authorization: `Bearer ${process.env.LLAMA_API_KEY}` } : {}),
  };
}

/**
 * Ensures the model backend is ready to accept the request; reports progress
 * via onStatus. A vast instance named in VAST_*: start the pod and
 * poll llama-server /health (see lib/pod.ts). Modal and the static direct
 * setup: only poll /health — Modal scales itself, and the proxy holds the
 * request while the server is cold.
 */
export async function ensureModelUp(
  onStatus?: (msg: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (hasSharedLifecycle()) return ensurePodUp(onStatus, signal);
  return ensureLlamaHealthy(onStatus, signal);
}

/**
 * Chat-landing warmup: when a user lands on /chat, check whether the model
 * backend is up and start it if it is off, so their first chat message
 * doesn't pay the cold start. Cheaper than warming on login — visitors who
 * never intend to chat don't start the pod. Fire-and-forget — the page
 * render must never block or fail on pod control. On the deployed worker
 * the in-flight warmup is attached via ctx.waitUntil so it survives the
 * page response; in `next dev` (no worker context) it runs on the
 * standalone promise.
 */
export function warmModelOnChatLanding(): void {
  const p = (async (): Promise<void> => {
    try {
      await ensureModelUp();
      track("pod.post_login_warmup_complete", { "app.pod.warmup_trigger": "chat_landing" });
    } catch (e) {
      track("pod.post_login_warmup_failed", {
        "app.pod.warmup_trigger": "chat_landing",
        "app.pod.error": (e as Error).message.slice(0, 120),
      });
    }
  })();
  try {
    getCloudflareContext().ctx?.waitUntil(p);
  } catch {
    // Outside workerd (next dev): no execution context to attach to.
  }
}

/** Streams an OpenAI-compatible chat completion from the active provider.
 * `target` overrides the shared endpoint with the user's dedicated instance
 * (learned vast ip:port + per-instance API key + served alias). */
export async function modelChat(
  messages: Array<{ role: string; content: string }>,
  signal: AbortSignal,
  target?: { base: string; apiKey: string; model: string },
): Promise<Response> {
  // llama.cpp ≥0.5.0-dev rejects requests without an explicit model name
  // ("model name is missing from the request"). The value must match the
  // instance's llama-server --alias (LLAMA_MODEL_ID), else "model not found".
  const model = target?.model ?? process.env.LLAMA_MODEL_ID;
  const body = JSON.stringify(model ? { stream: true, model, messages } : { stream: true, messages });
  const base = target ? target.base : await llamaBase();
  const headers = target
    ? { "content-type": "application/json", Authorization: `Bearer ${target.apiKey}` }
    : llamaHeaders();
  return fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers,
    body,
    signal,
  });
}

/**
 * Activity and stream leases. Meaningful only when there is a pod to stop, so
 * the provider gate lives here, once, rather than being re-tested by a wrapper
 * per call. Every call is fire-and-forget: the controller swallows its own
 * errors, and a control-plane hiccup must never fail a chat request.
 */
export function touchModelActivity(): void {
  if (hasSharedLifecycle()) void podControl().touchActivity();
}
export function beginModelStream(userId: string): void {
  if (hasSharedLifecycle()) void podControl().beginStream(userId);
}
export function renewModelStream(userId: string): void {
  if (hasSharedLifecycle()) void podControl().renewStream(userId);
}
export function endModelStream(userId: string): void {
  if (hasSharedLifecycle()) void podControl().endStream(userId);
}