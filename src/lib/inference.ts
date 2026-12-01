import { getCloudflareContext } from "@opennextjs/cloudflare";
import { track } from "@/lib/telemetry";

/**
 * The model backend: Strata serving the Qwen3.8-Flash-Next GGUF on Modal.
 *
 * One credential covers two checks. The request passes Modal's gateway
 * (`requires_proxy_auth`) and then Strata's own API key, and both accept the
 * same value: the workspace proxy token, `wk-<id>.ws-<secret>`, sent as
 * `Authorization: Bearer`. Modal documents that joined form, so the two layers
 * never disagree about which header they own.
 *
 * Modal scales the app to zero on its own side, so there is no instance
 * lifecycle here. This module only polls /health at LLAMA_SERVER_URL.
 */

const WARMUP_TIMEOUT_MS = () => Number(process.env.POD_WARMUP_TIMEOUT_SECONDS || 300) * 1000;

/** Backend base URL, e.g. https://<app>--qwen38-flash-next-strata-serve.modal.run. */
export function llamaBase(): string {
  return (process.env.LLAMA_SERVER_URL || "").replace(/\/$/, "");
}

/**
 * Authorization for the model backend: the one place llama-server's or the
 * Modal gateway's key (LLAMA_API_KEY) becomes a bearer header. Empty when the
 * key is unset, so an unauthenticated backend receives no auth header at all.
 *
 * The key form `wk-<id>.ws-<secret>` is the Modal workspace proxy token, which
 * both the gateway and Strata accept, so one header satisfies both checks.
 */
export function llamaAuthHeaders(): Record<string, string> {
  const key = process.env.LLAMA_API_KEY;
  return key ? { authorization: `Bearer ${key}` } : {};
}

function llamaHeaders(): Record<string, string> {
  return { "content-type": "application/json", ...llamaAuthHeaders() };
}

/** Backend health check at the configured base. */
export async function llamaHealthy(): Promise<boolean> {
  const base = llamaBase();
  if (!base) return false;
  try {
    const res = await fetch(`${base}/health`, {
      headers: llamaAuthHeaders(),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return false;
    const body = (await res.json().catch(() => null)) as {
      status?: string;
      loaded?: boolean;
    } | null;
    // Strata answers status "ok" with loaded:false while a background load
    // runs; a false ready here would start billing before the weights exist.
    return body?.status === "ok" && body?.loaded !== false;
  } catch {
    return false;
  }
}

/**
 * Polls the backend /health until it answers "loaded", reporting progress via
 * onStatus. Resolves only once the weights are resident — a container that is
 * starting is not "up", and billing starts at the first token.
 */
export async function ensureModelUp(
  onStatus?: (msg: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + WARMUP_TIMEOUT_MS();
  for (;;) {
    if (signal?.aborted) {
      throw new Error("client disconnected during model warmup");
    }
    if (await llamaHealthy()) {
      onStatus?.("ready");
      return;
    }
    if (Date.now() > deadline) {
      // A cold backend that is still starting is slow, not broken. Say so:
      // nothing was billed (billing starts at the first token), so the retry
      // is free, and "timed out" made users think the service had failed.
      throw new Error(
        "the model is still starting up — nothing was charged. Send again in a moment, or retry and it will usually succeed.",
      );
    }
    onStatus?.("model_loading");
    await sleep(3000);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Chat-landing warmup: when a user lands on /chat, poll the model backend so
 * their first chat message doesn't pay the cold start. Fire-and-forget — the
 * page render must never block or fail on it. On the deployed worker the
 * in-flight warmup is attached via ctx.waitUntil so it survives the page
 * response; in `next dev` (no worker context) it runs on the standalone
 * promise.
 */
export function warmModelOnChatLanding(): void {
  const p = (async (): Promise<void> => {
    try {
      await ensureModelUp();
      track("model.post_login_warmup_complete", { "app.model.warmup_trigger": "chat_landing" });
    } catch (e) {
      track("model.post_login_warmup_failed", {
        "app.model.warmup_trigger": "chat_landing",
        "app.model.error": (e as Error).message.slice(0, 120),
      });
    }
  })();
  try {
    getCloudflareContext().ctx?.waitUntil(p);
  } catch {
    // Outside workerd (next dev): no execution context to attach to.
  }
}

/** Streams an OpenAI-compatible chat completion from the served model. */
export async function modelChat(
  messages: Array<{ role: string; content: string }>,
  signal: AbortSignal,
): Promise<Response> {
  // The OpenAI schema wants a model name and llama.cpp rejects requests
  // without one ("model name is missing from the request"). Strata serves the
  // loaded model under any name, so LLAMA_MODEL_ID is the Worker's own
  // contract rather than a backend alias.
  const model = process.env.LLAMA_MODEL_ID;
  const body = JSON.stringify(model ? { stream: true, model, messages } : { stream: true, messages });
  return fetch(`${llamaBase()}/v1/chat/completions`, {
    method: "POST",
    headers: llamaHeaders(),
    body,
    signal,
  });
}
