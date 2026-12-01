/** SSE frame parsing, frame-to-state dispatch, and the read loop for
 *  /api/chat streams.
 *
 *  The parser was extracted verbatim from ChatClient's send loop: frames split
 *  on "\n\n", `event: <name>` and `data: <json>` lines, incomplete frames
 *  retained in the buffer for the next chunk. Throws on malformed JSON —
 *  callers already guard with try/catch.
 *
 *  Dispatch and the read loop sit beside the parser because they are one
 *  protocol: frames in, transcript state and the facts the page carries
 *  elsewhere (chat id, balance, error) out. None of it touches React, so it is
 *  tested with concrete frames and a concrete chunk list.
 *
 *  A send owns an identity (`createSendGate`). The loop asks the gate before
 *  every write, so a send that navigation cancelled cannot append a token to a
 *  thread the user has left. Its abort is reported as a cancellation, not as a
 *  connection failure.
 */
import type { Message } from "@/components/chat/types";
import { isStreamPhase, type StreamPhase } from "@/lib/chat/stream-phase";

export interface SseEvent {
  name: string;
  data: Record<string, unknown>;
}

/** Feed one decoded chunk; returns the complete events it ends and the
 *  partial frame to retain for the next chunk. */
export function parseSseEvents(buffer: string, text: string): { events: SseEvent[]; buffer: string } {
  buffer += text;
  const events: SseEvent[] = [];
  const frames = buffer.split("\n\n");
  buffer = frames.pop() ?? "";
  for (const frame of frames) {
    const lines = frame.split("\n");
    const name = lines.find((l) => l.startsWith("event: "))?.slice(7);
    const dataLine = lines.find((l) => l.startsWith("data: "))?.slice(6);
    if (!name || !dataLine) continue;
    events.push({ name, data: JSON.parse(dataLine) as Record<string, unknown> });
  }
  return { events, buffer };
}

/** What the transcript renders: the bubbles on screen and the phase note. A
 *  navigation replaces this whole value, so no token can land in a thread the
 *  user has left. */
export interface ChatStreamState {
  messages: Message[];
  phase: StreamPhase | null;
}

/** A fact a frame carries beyond the transcript. Turning these into state is
 *  the caller's job; naming them is dispatch's. */
export type ChatStreamSignal =
  | { type: "chat_meta"; chatId: string }
  | { type: "done"; balanceSeconds: number | null }
  | { type: "error"; message: string };

/** Append the user's message and the assistant bubble its tokens fill. The
 *  bubble is created as part of the send, so token dispatch never assumes one
 *  exists. */
export function beginTurn(state: ChatStreamState, text: string): ChatStreamState {
  return {
    messages: [
      ...state.messages,
      { role: "user", content: text },
      { role: "assistant", content: "" },
    ],
    phase: null,
  };
}

/** Undo the assistant bubble a turn opened, for a send that never streamed.
 *  The user's message stays: it was theirs to send, not the stream's to lose. */
export function rollbackTurn(state: ChatStreamState): ChatStreamState {
  const last = state.messages[state.messages.length - 1];
  return last?.role === "assistant"
    ? { messages: state.messages.slice(0, -1), phase: null }
    : state;
}

/** Append one token to the assistant bubble the turn opened. With no assistant
 *  bubble to fill, start one instead of throwing: a missing placeholder must
 *  not become a fake connection failure. */
function appendToken(messages: Message[], text: string): Message[] {
  if (text === "") return messages;
  const last = messages[messages.length - 1];
  if (last?.role === "assistant") {
    return [...messages.slice(0, -1), { role: "assistant", content: last.content + text }];
  }
  return [...messages, { role: "assistant", content: text }];
}

/** Apply the frames that change the transcript. Unknown event names change
 *  nothing; an unknown phase clears the note rather than guessing about money. */
function applyFrames(state: ChatStreamState, events: readonly SseEvent[]): ChatStreamState {
  let messages = state.messages;
  let phase = state.phase;

  for (const event of events) {
    if (event.name === "token") {
      messages = appendToken(messages, typeof event.data.text === "string" ? event.data.text : "");
    } else if (event.name === "phase") {
      phase = isStreamPhase(event.data.phase) ? event.data.phase : null;
    }
  }

  return messages === state.messages && phase === state.phase
    ? state
    : { messages, phase };
}

/** The facts a frame list carries beyond the transcript. */
function framesSignals(events: readonly SseEvent[]): ChatStreamSignal[] {
  const signals: ChatStreamSignal[] = [];
  for (const event of events) {
    if (event.name === "chat_meta") {
      if (typeof event.data.chatId === "string") {
        signals.push({ type: "chat_meta", chatId: event.data.chatId });
      }
    } else if (event.name === "done") {
      signals.push({
        type: "done",
        balanceSeconds: typeof event.data.balanceSeconds === "number" ? event.data.balanceSeconds : null,
      });
    } else if (event.name === "error") {
      signals.push({
        type: "error",
        message: typeof event.data.message === "string" ? event.data.message : "stream error",
      });
    }
  }
  return signals;
}

/** One chunk's dispatch: the transcript after it and the facts it carried. */
export interface ChatStreamDispatch {
  state: ChatStreamState;
  signals: ChatStreamSignal[];
}

/** Parse-and-dispatch one chunk at one seam. */
export function dispatchFrames(
  state: ChatStreamState,
  events: readonly SseEvent[],
): ChatStreamDispatch {
  return { state: applyFrames(state, events), signals: framesSignals(events) };
}

/** One send's proof of identity: its id and the signal that cancels it. */
export interface ChatStreamSend {
  readonly id: number;
  readonly signal: AbortSignal;
}

/** Hands out send identities. Only the newest send may dispatch frames; a
 *  cancel or a newer send makes every earlier id stale and aborts its fetch. */
export interface ChatStreamSendGate {
  /** Start a send; any send it supersedes is aborted and becomes stale. */
  begin(): ChatStreamSend;
  /** Whether `id` is still the send whose frames may reach the transcript. */
  isCurrent(id: number): boolean;
  /** Cancel the active send. It stays stale if its frames keep arriving. */
  cancel(): void;
}

export function createSendGate(): ChatStreamSendGate {
  let nextId = 1;
  let active: { id: number; controller: AbortController } | null = null;

  function release(): void {
    const previous = active;
    active = null;
    previous?.controller.abort();
  }

  return {
    begin() {
      release();
      const id = nextId++;
      const controller = new AbortController();
      active = { id, controller };
      return { id, signal: controller.signal };
    },
    isCurrent(id) {
      return active?.id === id;
    },
    cancel: release,
  };
}

/** Whether a send was cancelled rather than failing. Cancelling a send is
 *  exactly "the gate no longer holds it": the gate aborts a controller only
 *  while clearing it, so a current send is never aborted. A cancelled send must
 *  never be reported as a connection loss. */
export function sendCancelled(gate: ChatStreamSendGate, id: number): boolean {
  return !gate.isCurrent(id);
}

/** Dispatch a chunk for `id` only while that send is current. A cancelled
 *  send's late frames return null: they are dropped, never written. */
export function dispatchForSend(
  gate: ChatStreamSendGate,
  id: number,
  state: ChatStreamState,
  events: readonly SseEvent[],
): ChatStreamDispatch | null {
  return gate.isCurrent(id) ? dispatchFrames(state, events) : null;
}

/** Where a read loop's results go. `onChunk` receives the transcript after
 *  each dispatched chunk and the signals that chunk carried. */
export interface ChatStreamSink {
  onChunk(state: ChatStreamState, signals: ChatStreamSignal[]): void;
}

export interface ChatStreamRead {
  /** The transcript after the last chunk that was dispatched. */
  state: ChatStreamState;
  /** True when the send stopped being current before the stream ended. */
  cancelled: boolean;
}

/**
 * Read decoded chunks until the stream ends or the send is superseded. Every
 * exit path stops the source: a cancelled send cancels its iterator instead of
 * leaving it live, and a later frame is dropped rather than dispatched.
 *
 * Resolves `cancelled: true` when the send went stale — including when its
 * aborted fetch rejects — and rethrows anything else, so the caller can report
 * a real transport failure and stay silent about a cancellation.
 */
export async function readChatStream({
  send,
  gate,
  chunks,
  initial,
  sink,
}: {
  send: ChatStreamSend;
  gate: ChatStreamSendGate;
  chunks: AsyncIterable<string>;
  initial: ChatStreamState;
  sink: ChatStreamSink;
}): Promise<ChatStreamRead> {
  let state = initial;
  let buffer = "";
  const iterator = chunks[Symbol.asyncIterator]();
  try {
    for (;;) {
      // Check before pulling: a cancelled send stops reading rather than
      // consuming a chunk it would only drop.
      if (!gate.isCurrent(send.id)) return { state, cancelled: true };
      const { done, value } = await iterator.next();
      if (done) break;
      const parsed = parseSseEvents(buffer, value);
      buffer = parsed.buffer;
      const dispatched = dispatchForSend(gate, send.id, state, parsed.events);
      if (!dispatched) return { state, cancelled: true };
      const changed = dispatched.state !== state;
      state = dispatched.state;
      if (changed || dispatched.signals.length > 0) {
        sink.onChunk(state, dispatched.signals);
      }
    }
  } catch (error) {
    if (sendCancelled(gate, send.id)) return { state, cancelled: true };
    throw error;
  } finally {
    // Every exit path stops the source; a live body would keep the stream (and
    // its billing) running after the user left it.
    await iterator.return?.();
  }
  return { state, cancelled: !gate.isCurrent(send.id) };
}
