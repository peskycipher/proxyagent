/**
 * Pod-control backend selection: the REST client whose getPod/startPod/stopPod
 * the lifecycle layer talks to, plus the llama-server health probe shared by
 * every provider. "direct" + a configured vast instance uses the vast client;
 * everything else falls back to the Runpod client (never reached unless a
 * shared lifecycle exists — see hasSharedLifecycle in ./provider).
 */

import * as runpod from "@/lib/runpod";
import * as vast from "@/lib/vast";
import { activeProvider } from "@/lib/provider";

const podClient = () => (vast.configured() ? vast : runpod);

export const getPod = () => podClient().getPod();
export const startPod = () => podClient().startPod();
export const stopPod = () => podClient().stopPod();
export const isConflict = (e: unknown) => podClient().isConflict(e);

/**
 * llama-server /health at LLAMA_SERVER_URL with LLAMA_API_KEY, whichever
 * provider serves it. Modal has no pod to inspect, so health is the only
 * signal it offers — and it is the ground truth the warmup poll needs.
 */
export const llamaHealthy = () =>
  activeProvider() === "runpod" ? runpod.llamaHealthy() : vast.llamaHealthy();
