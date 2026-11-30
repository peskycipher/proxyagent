import { configured as vastConfigured } from "@/lib/vast";

/**
 * Which backend serves chat — the single source of truth for provider choice.
 *
 * - "modal": Qwen3.8 on Modal's serverless GPU. Modal scales the app to zero
 *   on its side, so this app only polls llama-server /health; there is no pod
 *   to start, stop, or idle-stop.
 * - "direct": llama-server on a vast.ai instance. With VAST_API_KEY +
 *   VAST_INSTANCE_ID naming the shared box it gains a managed lifecycle.
 * - "runpod": the legacy rollback path (RUNPOD_* vars).
 *
 * MODEL_PROVIDER wins. Without it, an explicit RunPod pair selects runpod and
 * everything else is the vast "direct" path. An unrecognized value throws:
 * guessing would drive the wrong provider's lifecycle against real instances.
 */
export type InferenceProvider = "runpod" | "direct" | "modal";

export function activeProvider(): InferenceProvider {
  const explicit = process.env.MODEL_PROVIDER;
  if (explicit === "runpod" || explicit === "direct" || explicit === "modal") return explicit;
  if (explicit) {
    throw new Error(`MODEL_PROVIDER="${explicit}" must be one of runpod, direct, modal`);
  }
  return process.env.RUNPOD_POD_ID && process.env.RUNPOD_API_KEY ? "runpod" : "direct";
}

/** True when the shared box is a provider pod this app starts and idle-stops. */
export function hasSharedLifecycle(): boolean {
  const provider = activeProvider();
  return (provider === "direct" && vastConfigured()) || provider === "runpod";
}
