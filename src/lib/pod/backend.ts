/**
 * Pod-control backend: the vast.ai client behind the shared-instance
 * lifecycle, plus the llama-server health probe every provider uses.
 *
 * There is one lifecycle provider. RunPod was removed once its pod was gone
 * and production moved to Modal; its client was dead code that the provider
 * selector still had to route around.
 */

import * as vast from "@/lib/vast";

export const getPod = () => vast.getPod();
export const startPod = () => vast.startPod();
export const stopPod = () => vast.stopPod();
export const isConflict = (e: unknown) => vast.isConflict(e);

/**
 * llama-server /health at LLAMA_SERVER_URL with LLAMA_API_KEY. Modal has no
 * pod to inspect, so health is the only signal it offers, and it is the ground
 * truth the warmup poll needs.
 */
export const llamaHealthy = () => vast.llamaHealthy();
