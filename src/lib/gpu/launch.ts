import { ONSTARTUP_SCRIPT } from "./onstartup-script";

/**
 * The launch shell shipped to a rented instance.
 *
 * Pure: it takes the per-model facts and returns the script string. No
 * network, no provider payload. It used to be assembled inline inside the
 * function that selects an offer and issues the provider call, so the only way
 * to see the string was to intercept a global `fetch` and parse the request
 * body.
 *
 * Two invariants live here because this is where they are enforced:
 *
 * 1. Every export precedes the script. `setup.sh` reads `RENTAL_CONTEXT` while
 *    it runs, so an export placed after it leaves the window at the fallback.
 * 2. `SERVED_NAME` is what the instance answers to. The chat proxy sends the
 *    offered model's name as `model`, so the two must be the same string or an
 *    admin-added model answers "model not found".
 */
export interface LaunchInput {
  apiKey: string;
  /** The name the instance serves; the chat proxy sends the same string. */
  servedName: string;
  /** Hugging Face repo, when the rental serves an admin-added model. */
  hfRepo?: string | null;
  /** GGUF shard filenames, space-joined into the download loop. */
  modelFiles?: string[];
  /** Context window to size the engine for; null keeps the script's fallback. */
  contextTokens?: number | null;
  /** Slots the engine keeps open; null keeps the script's fallback of 1. */
  parallel?: number | null;
}

/** A shell assignment whose value is JSON-quoted, so any name survives. */
function exportLine(name: string, value: string): string {
  return `export ${name}=${JSON.stringify(value)}\n`;
}

export function launchScript(input: LaunchInput): string {
  // Order is load-bearing: exports first, the script that reads them second.
  let script = exportLine("API_KEY", input.apiKey);
  script += exportLine("MODEL_NAME", input.servedName);
  if (input.hfRepo) {
    script += exportLine("HF_REPO", input.hfRepo);
    script += exportLine("MODEL_FILES", (input.modelFiles ?? []).join(" "));
  }
  if (typeof input.contextTokens === "number" && input.contextTokens > 0) {
    script += exportLine("RENTAL_CONTEXT", String(Math.floor(input.contextTokens)));
  }
  if (typeof input.parallel === "number" && input.parallel > 0) {
    script += exportLine("RENTAL_PARALLEL", String(Math.floor(input.parallel)));
  }
  return `${script}${ONSTARTUP_SCRIPT}\n`;
}
