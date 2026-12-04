/**
 * What a chat stream is doing, as one value from a closed set, with the note
 * shown for each phase. The billing fact sits beside the phase that makes it
 * true:
 *
 * - `warmup` runs before `BilledStream.startMetering()`, so it is free.
 * - `thinking` and `answering` run after it, so every second is billed.
 *
 * Billing starts when the upstream accepts the request, not when the first
 * content token arrives. The old free-form status strings rendered "Nothing is charged
 * until it starts answering" beside the thinking line, which was false: the
 * meter had already started. Copy about money states the mechanism, so it is
 * written once, here.
 *
 * `answering` has no note on purpose: the answer is on screen, and the note's
 * job is to explain a wait. Entering `answering` clears whatever the wait
 * said, the same way the old `ready` status cleared the thinking line.
 */

export const STREAM_PHASES = ["warmup", "thinking", "answering"] as const;

export type StreamPhase = (typeof STREAM_PHASES)[number];

const COPY: Record<StreamPhase, string | null> = {
  warmup:
    "the model is waking up; the first reply can take a minute — nothing is charged yet",
  thinking: "waiting for the first token — this time is billed",
  answering: null,
};

export function isStreamPhase(value: unknown): value is StreamPhase {
  return (
    typeof value === "string" &&
    (STREAM_PHASES as readonly string[]).includes(value)
  );
}

/**
 * The note for a phase, or null when there is none: the `answering` phase, no
 * phase at all, or a phase this client does not know. An unknown phase must
 * never produce a guessed statement about money.
 */
export function streamPhaseCopy(phase: unknown): string | null {
  return isStreamPhase(phase) ? COPY[phase] : null;
}
