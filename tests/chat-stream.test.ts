import { describe, expect, it } from "vitest";
import {
  beginTurn,
  createSendGate,
  dispatchFrames,
  dispatchForSend,
  parseSseEvents,
  readChatStream,
  rollbackTurn,
  sendCancelled,
  type ChatStreamState,
} from "@/app/chat/sse-events";

// ---------------------------------------------------------------------------
// Frame -> state dispatch, at the same seam as the frame parser
// ---------------------------------------------------------------------------

const EMPTY: ChatStreamState = { messages: [], phase: null };

/** The protocol on the wire, fed through the parser the way a reader feeds it. */
function parseAll(chunks: string[]) {
  let buffer = "";
  const events = [];
  for (const chunk of chunks) {
    const parsed = parseSseEvents(buffer, chunk);
    buffer = parsed.buffer;
    events.push(...parsed.events);
  }
  return events;
}

describe("frame dispatch", () => {
  it("appends each token to the assistant bubble the send opened", () => {
    const started = beginTurn(EMPTY, "hello");
    expect(started.messages).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "" },
    ]);

    const { state } = dispatchFrames(
      started,
      parseAll(['event: token\ndata: {"text":"hel"}\n\n', 'event: token\ndata: {"text":"lo"}\n\n']),
    );

    expect(state.messages).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "hello" },
    ]);
  });

  it("sets the phase note for a known phase and clears it for an unknown one", () => {
    const thinking = dispatchFrames(EMPTY, parseAll(['event: phase\ndata: {"phase":"thinking"}\n\n'])).state;
    expect(thinking.phase).toBe("thinking");

    const bogus = dispatchFrames(thinking, parseAll(['event: phase\ndata: {"phase":"teleporting"}\n\n'])).state;
    expect(bogus.phase).toBeNull();
    expect(bogus.messages).toBe(thinking.messages);
  });

  it("carries chat id, balance, and error as signals rather than transcript state", () => {
    const { state, signals } = dispatchFrames(
      EMPTY,
      parseAll([
        'event: chat_meta\ndata: {"chatId":"c7"}\n\n',
        'event: done\ndata: {"balanceSeconds":42}\n\n',
        'event: error\ndata: {"message":"upstream"}\n\n',
      ]),
    );
    expect(state).toEqual(EMPTY);
    expect(signals).toEqual([
      { type: "chat_meta", chatId: "c7" },
      { type: "done", balanceSeconds: 42 },
      { type: "error", message: "upstream" },
    ]);
  });

  it("defaults a malformed error frame and a missing balance instead of throwing", () => {
    expect(dispatchFrames(EMPTY, parseAll(['event: error\ndata: {}\n\n'])).signals).toEqual([
      { type: "error", message: "stream error" },
    ]);
    expect(
      dispatchFrames(EMPTY, parseAll(['event: done\ndata: {"billedSeconds":1}\n\n'])).signals,
    ).toEqual([{ type: "done", balanceSeconds: null }]);
  });

  it("ignores an event name the protocol does not define", () => {
    const { state, signals } = dispatchFrames(EMPTY, parseAll(['event: status\ndata: {"status":"ready"}\n\n']));
    expect(state).toBe(EMPTY);
    expect(signals).toEqual([]);
  });

  it("dispatches a hand-built frame list with no parser or React in the way", () => {
    // The seam the ticket asks for: a concrete list of frames in, state out.
    const { state, signals } = dispatchFrames(beginTurn(EMPTY, "q"), [
      { name: "token", data: { text: "a" } },
      { name: "token", data: { text: "b" } },
      { name: "phase", data: { phase: "answering" } },
      { name: "chat_meta", data: { chatId: "c1" } },
    ]);
    expect(state.messages.at(-1)).toEqual({ role: "assistant", content: "ab" });
    expect(state.phase).toBe("answering");
    expect(signals).toEqual([{ type: "chat_meta", chatId: "c1" }]);
  });

  it("starts an assistant bubble rather than throwing when no placeholder exists", () => {
    // The pre-ticket defect: token dispatch indexed `messages[length - 1]` and
    // read `.content` off undefined, which the catch reported as a lost link.
    const { state } = dispatchFrames(EMPTY, parseAll(['event: token\ndata: {"text":"orphan"}\n\n']));
    expect(state.messages).toEqual([{ role: "assistant", content: "orphan" }]);
  });
});

describe("turn rollback", () => {
  it("removes the assistant placeholder and keeps the user's message", () => {
    const started = beginTurn({ messages: [], phase: "thinking" }, "question");
    expect(rollbackTurn(started)).toEqual({
      messages: [{ role: "user", content: "question" }],
      phase: null,
    });
  });

  it("leaves a transcript whose last bubble is the user's untouched", () => {
    const state: ChatStreamState = { messages: [{ role: "user", content: "q" }], phase: null };
    expect(rollbackTurn(state)).toBe(state);
  });
});

// ---------------------------------------------------------------------------
// A send has an identity; navigation cancels it and its frames are dropped
// ---------------------------------------------------------------------------

function chunked(...chunks: string[]): AsyncIterable<string> {
  return (async function* () {
    for (const chunk of chunks) yield chunk;
  })();
}

describe("send identity", () => {
  it("makes a cancelled send stale so its later frames never dispatch", () => {
    const gate = createSendGate();
    const send = gate.begin();
    expect(gate.isCurrent(send.id)).toBe(true);

    const frame = parseAll(['event: token\ndata: {"text":"late"}\n\n']);
    expect(dispatchForSend(gate, send.id, beginTurn(EMPTY, "q"), frame)?.state.messages).toHaveLength(2);

    gate.cancel();
    expect(gate.isCurrent(send.id)).toBe(false);
    expect(dispatchForSend(gate, send.id, beginTurn(EMPTY, "q"), frame)).toBeNull();
  });

  it("aborts the previous send when a new one starts", () => {
    const gate = createSendGate();
    const first = gate.begin();
    const second = gate.begin();
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
    expect(gate.isCurrent(first.id)).toBe(false);
    expect(gate.isCurrent(second.id)).toBe(true);
  });

  it("keeps a cancelled send stale when a newer send begins", () => {
    const gate = createSendGate();
    const send = gate.begin();
    gate.cancel();
    const next = gate.begin();
    expect(gate.isCurrent(send.id)).toBe(false);
    expect(gate.isCurrent(next.id)).toBe(true);
  });
});

describe("read loop termination", () => {
  it("stops reading and drops the rest once the send is cancelled mid-stream", async () => {
    const gate = createSendGate();
    const send = gate.begin();
    const seen: string[] = [];
    let chunksPulled = 0;
    let sourceClosed = false;

    const chunks: AsyncIterable<string> = (async function* () {
      try {
        chunksPulled += 1;
        yield 'event: token\ndata: {"text":"first"}\n\n';
        chunksPulled += 1;
        yield 'event: token\ndata: {"text":"second"}\n\n';
      } finally {
        sourceClosed = true;
      }
    })();

    const result = await readChatStream({
      send,
      gate,
      chunks,
      initial: beginTurn(EMPTY, "q"),
      sink: {
        onChunk(state) {
          seen.push(state.messages[state.messages.length - 1].content);
          // The user opens another chat while the reply streams, exactly as a
          // navigation does between chunks.
          gate.cancel();
        },
      },
    });

    expect(seen).toEqual(["first"]);
    expect(result.cancelled).toBe(true);
    expect(result.state.messages[result.state.messages.length - 1]).toEqual({
      role: "assistant",
      content: "first",
    });
    // The second chunk was never pulled: the loop checks the send before
    // asking the source for more, so a cancelled send does not drain it.
    expect(chunksPulled).toBe(1);
    // The source is closed on the way out, so a live body does not keep
    // streaming (and billing) after the user left it.
    expect(sourceClosed).toBe(true);
  });

  it("reports a cancellation rather than throwing when an aborted fetch fails", async () => {
    const gate = createSendGate();
    const send = gate.begin();
    gate.cancel();
    const abort = Object.assign(new Error("The user aborted a request."), { name: "AbortError" });

    const chunks: AsyncIterable<string> = (async function* () {
      throw abort;
    })();

    const result = await readChatStream({
      send,
      gate,
      chunks,
      initial: EMPTY,
      sink: { onChunk() {} },
    });

    expect(result.cancelled).toBe(true);
    expect(sendCancelled(gate, send.id)).toBe(true);
  });

  it("rethrows a transport failure so the caller can report it", async () => {
    const gate = createSendGate();
    const send = gate.begin();
    const failure = new Error("socket hang up");

    const chunks: AsyncIterable<string> = (async function* () {
      yield 'event: token\ndata: {"text":"partial"}\n\n';
      throw failure;
    })();

    await expect(
      readChatStream({ send, gate, chunks, initial: EMPTY, sink: { onChunk() {} } }),
    ).rejects.toBe(failure);
    expect(sendCancelled(gate, send.id)).toBe(false);
  });

  it("finishes normally with cancelled false when the stream ends first", async () => {
    const gate = createSendGate();
    const send = gate.begin();
    const result = await readChatStream({
      send,
      gate,
      chunks: chunked('event: token\ndata: {"text":"whole"}\n\n', 'event: done\ndata: {"balanceSeconds":9}\n\n'),
      initial: beginTurn(EMPTY, "q"),
      sink: { onChunk() {} },
    });
    expect(result.cancelled).toBe(false);
    expect(result.state.messages[result.state.messages.length - 1]).toEqual({
      role: "assistant",
      content: "whole",
    });
  });
});

// ---------------------------------------------------------------------------
// The user-visible story: leave a thread mid-stream, the other thread is intact
// ---------------------------------------------------------------------------

describe("navigation mid-stream", () => {
  /** What the hook renders: the sink writes here, navigation replaces it.
   *  `writes` is how many times the stream reached the transcript, so a late
   *  frame from a cancelled send is visible even when navigation overwrites
   *  the value that followed. */
  function session(initial: ChatStreamState) {
    let transcript = initial;
    let error: string | null = null;
    const writes: ChatStreamState[] = [];
    return {
      get transcript() {
        return transcript;
      },
      get error() {
        return error;
      },
      get writes(): ChatStreamState[] {
        return writes;
      },
      replace(next: ChatStreamState) {
        transcript = next;
      },
      sink: {
        onChunk(state: ChatStreamState) {
          writes.push(state);
          transcript = state;
        },
      },
      report(message: string) {
        error = message;
      },
    };
  }

  it("leaves the other thread's messages untouched and reports no error", async () => {
    const gate = createSendGate();
    const send = gate.begin();
    const otherThread: ChatStreamState = {
      messages: [
        { role: "user", content: "old question" },
        { role: "assistant", content: "old answer" },
      ],
      phase: null,
    };
    const s = session(beginTurn(EMPTY, "new question"));

    const chunks: AsyncIterable<string> = (async function* () {
      yield 'event: token\ndata: {"text":"streaming"}\n\n';
      yield 'event: token\ndata: {"text":" in the wrong thread"}\n\n';
    })();

    const read = readChatStream({
      send,
      gate,
      chunks,
      initial: s.transcript,
      sink: {
        onChunk(state) {
          s.sink.onChunk(state);
          // The user clicks another chat: the send is cancelled and the loaded
          // thread replaces the transcript.
          gate.cancel();
          s.replace(otherThread);
        },
      },
    });

    const result = await read;
    if (!sendCancelled(gate, send.id)) s.report("connection lost");

    expect(result.cancelled).toBe(true);
    expect(s.error).toBeNull();
    expect(s.transcript).toEqual(otherThread);
    // Exactly one write, from the chunk before navigation. A late token from
    // the cancelled send would be a second write.
    expect(s.writes).toHaveLength(1);
    expect(s.writes[0].messages.at(-1)).toEqual({ role: "assistant", content: "streaming" });
  });

  it("a new chat mid-stream leaves an empty transcript with no error", async () => {
    const gate = createSendGate();
    const send = gate.begin();
    const s = session(beginTurn(EMPTY, "q"));

    const chunks: AsyncIterable<string> = (async function* () {
      yield 'event: token\ndata: {"text":"partial"}\n\n';
      yield 'event: token\ndata: {"text":"more"}\n\n';
    })();

    const read = readChatStream({
      send,
      gate,
      chunks,
      initial: s.transcript,
      sink: {
        onChunk(state) {
          s.sink.onChunk(state);
          // "+ New chat" cancels the send and empties the transcript.
          gate.cancel();
          s.replace(EMPTY);
        },
      },
    });

    const result = await read;
    if (!sendCancelled(gate, send.id)) s.report("connection lost");

    expect(result.cancelled).toBe(true);
    expect(s.error).toBeNull();
    expect(s.transcript).toEqual(EMPTY);
    expect(s.writes).toHaveLength(1);
  });
});
