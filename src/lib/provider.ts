import { configured as vastConfigured } from "@/lib/vast";

/**
 * Which backend serves chat — the single source of truth for provider choice.
 *
 * - "modal": Qwen3.8 on Modal's serverless GPU. Modal scales the app to zero
 *   on its side, so this app only polls llama-server /health; there is no pod
 *   to start, stop, or idle-stop.
 * - "direct": llama-server on a vast.ai instance. With VAST_API_KEY +
 *   VAST_INSTANCE_ID naming the shared box it gains a managed lifecycle.
 *
 * MODEL_PROVIDER wins. Without it the vast "direct" path is assumed. An
 * unrecognized value throws: guessing would drive a provider's lifecycle
 * against real instances.
 *
 * RunPod was removed: its pod no longer existed and production serves from
 * Modal, so the provider and its client were dead weight on every code path
 * that had to route around them.
 */
export type InferenceProvider = "direct" | "modal";

export function activeProvider(): InferenceProvider {
  const explicit = process.env.MODEL_PROVIDER;
  if (explicit === "direct" || explicit === "modal") return explicit;
  if (explicit) {
    throw new Error(`MODEL_PROVIDER="${explicit}" must be one of direct, modal`);
  }
  return "direct";
}

/** True when the shared box is a vast instance this app starts and idle-stops. */
export function hasSharedLifecycle(): boolean {
  return activeProvider() === "direct" && vastConfigured();
}
