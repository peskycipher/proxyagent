import { describe, expect, it, vi, beforeEach } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import MessageList from "@/components/chat/message-list";
import {
  STREAM_PHASES,
  isStreamPhase,
  streamPhaseCopy,
  type StreamPhase,
} from "@/lib/chat/stream-phase";

// ---------------------------------------------------------------------------
// The phase module: one closed set, copy beside the billing fact
// ---------------------------------------------------------------------------

describe("stream phase copy", () => {
  it("declares exactly the three phases a stream can be in", () => {
    expect(STREAM_PHASES).toEqual(["warmup", "thinking", "answering"]);
  });

  it("says nothing is charged during warmup, when the meter is not running", () => {
    expect(streamPhaseCopy("warmup")).toMatch(/nothing is charged/i);
  });

  it("says the thinking wait is billed, and never claims it is free", () => {
    const copy = streamPhaseCopy("thinking");
    expect(copy).toMatch(/billed/i);
    // The defect this ticket fixes: the thinking line sat beside a claim that
    // nothing was charged, while the meter had already started.
    expect(copy).not.toMatch(/nothing is charged/i);
  });

  it("shows no note once the answer is arriving", () => {
    expect(streamPhaseCopy("answering")).toBeNull();
  });

  it("shows no note for an unknown phase, a missing one, or a non-string", () => {
    expect(streamPhaseCopy("teleporting")).toBeNull();
    expect(streamPhaseCopy("ready")).toBeNull();
    expect(streamPhaseCopy(null)).toBeNull();
    expect(streamPhaseCopy(undefined)).toBeNull();
    expect(streamPhaseCopy(7)).toBeNull();
  });

  it("recognises only phases in the closed set", () => {
    expect(isStreamPhase("warmup")).toBe(true);
    expect(isStreamPhase("thinking")).toBe(true);
    expect(isStreamPhase("answering")).toBe(true);
    expect(isStreamPhase("model is thinking")).toBe(false);
    expect(isStreamPhase("")).toBe(false);
    expect(isStreamPhase(0)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The transcript renders the module's copy, and nothing for a phase without it
// ---------------------------------------------------------------------------

const bottomRef = { current: null } as { current: HTMLDivElement | null };

function renderNote(phase: StreamPhase | null): string {
  return renderToStaticMarkup(
    createElement(MessageList, {
      messages: [],
      phase,
      error: "",
      streaming: true,
      bottomRef,
    }),
  );
}

describe("message list phase note", () => {
  it("renders the thinking copy when the wait is billed", () => {
    const html = renderNote("thinking");
    expect(html).toContain("msg-note");
    expect(html).toContain(streamPhaseCopy("thinking"));
  });

  it("renders the warmup copy while nothing is charged yet", () => {
    const html = renderNote("warmup");
    expect(html).toContain(streamPhaseCopy("warmup"));
  });

  it("renders no note for the answering phase or no phase at all", () => {
    expect(renderNote("answering")).not.toContain("msg-note");
    expect(renderNote(null)).not.toContain("msg-note");
  });
});

// ---------------------------------------------------------------------------
// The route: emits phases from the closed set, and still streams tokens
// ---------------------------------------------------------------------------

const hoisted = vi.hoisted(() => ({
  meteringCalls: 0,
  ensureModelUp: vi.fn(),
  modelChat: vi.fn(),
  startMetering: vi.fn(),
}));

vi.mock("@/lib/route-session", () => ({
  requireUser: async () => ({ id: "u1", email: "u@example.com" }),
  unauthorized: () => new Response("unauthorized", { status: 401 }),
}));

vi.mock("@/lib/credits", () => ({ balanceSeconds: async () => 500 }));

vi.mock("@/lib/inference", () => ({
  ensureModelUp: hoisted.ensureModelUp,
  modelChat: hoisted.modelChat,
}));

vi.mock("@/lib/telemetry", () => ({ track: vi.fn() }));

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/db", () => ({
  getDb: async () => ({
    get: async () => undefined,
    run: async () => ({ changes: 1 }),
    all: async () => [],
  }),
  newId: (prefix: string) => `${prefix}_test`,
}));

vi.mock("@/lib/chat/billed-stream", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/chat/billed-stream")>();
  return {
    ...actual,
    persistAssistantMessage: vi.fn(async () => undefined),
    openBilledRequest: vi.fn(async () => ({
      stream: {
        aborter: new AbortController(),
        startMetering: hoisted.startMetering,
      },
      cleanup: async (finalize?: (billed: number) => unknown) => {
        await finalize?.(3);
      },
    })),
  };
});

interface SseFrame {
  name: string;
  data: Record<string, unknown>;
}

function parseFrames(raw: string): SseFrame[] {
  return raw
    .split("\n\n")
    .filter((frame) => frame.trim() !== "")
    .map((frame) => {
      const lines = frame.split("\n");
      const name = lines.find((l) => l.startsWith("event: "))!.slice(7);
      const dataLine = lines.find((l) => l.startsWith("data: "))!.slice(6);
      return { name, data: JSON.parse(dataLine) as Record<string, unknown> };
    });
}

/** Drive the route and collect the frames the client receives, in order. */
async function runStream(): Promise<SseFrame[]> {
  const { POST } = await import("@/app/api/chat/route");
  const res = await POST(
    new Request("http://x/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hello" }),
    }),
  );
  expect(res.status).toBe(200);
  return parseFrames(await res.text());
}

/** A stream body from delta payloads, the way the model server sends them. */
function upstream(deltas: Array<Record<string, string>>): Response {
  return new Response(
    [
      ...deltas.map((d) => `data: ${JSON.stringify({ choices: [{ delta: d }] })}`),
      "data: [DONE]",
      "",
    ].join("\n\n"),
  );
}

function phasesOf(frames: SseFrame[]): unknown[] {
  return frames.filter((f) => f.name === "phase").map((f) => f.data.phase);
}

describe("POST /api/chat stream phases", () => {
  beforeEach(() => {
    hoisted.meteringCalls = 0;
    hoisted.startMetering.mockImplementation(() => {
      hoisted.meteringCalls += 1;
    });
    // The warmup poll reports one line per attempt; every attempt is the same
    // phase, so the client must see it once.
    hoisted.ensureModelUp.mockImplementation(async (onStatus: (s: string) => void) => {
      onStatus("model_loading");
      onStatus("model_loading");
      onStatus("ready");
    });
    hoisted.modelChat.mockImplementation(async () =>
      upstream([{ content: "Hel" }, { content: "lo" }]),
    );
  });

  it("emits the three phases in order, once each, for a plain answer", async () => {
    // No reasoning deltas: the billed wait before the first token is the only
    // source of `thinking`, so a stream that lost it would skip straight from
    // warmup to answering.
    const frames = await runStream();
    expect(phasesOf(frames)).toEqual(["warmup", "thinking", "answering"]);
  });

  it("never turns reasoning deltas into tokens or extra phases", async () => {
    hoisted.modelChat.mockImplementation(async () =>
      upstream([
        { reasoning_content: "a" },
        { reasoning_content: "b" },
        { content: "Hel" },
        { content: "lo" },
      ]),
    );
    const frames = await runStream();
    expect(phasesOf(frames)).toEqual(["warmup", "thinking", "answering"]);
    const tokens = frames.filter((f) => f.name === "token").map((f) => f.data.text);
    expect(tokens).toEqual(["Hel", "lo"]);
  });

  it("puts the phase before the first token, never after it", async () => {
    const frames = await runStream();
    const phaseAt = frames.findIndex((f) => f.name === "phase");
    const firstTokenAt = frames.findIndex((f) => f.name === "token");
    expect(phaseAt).toBeGreaterThan(-1);
    expect(firstTokenAt).toBeGreaterThan(-1);
    expect(phaseAt).toBeLessThan(firstTokenAt);
    expect(hoisted.meteringCalls).toBe(1);
  });

  it("never claims time is billed on a stream that never started metering", async () => {
    // `thinking`'s copy says the wait is billed, so it may only be emitted
    // after the meter runs. A stream that fails at startMetering must not
    // leave that claim on screen.
    hoisted.startMetering.mockImplementation(() => {
      throw new Error("meter failed");
    });
    const frames = await runStream();
    expect(phasesOf(frames)).toEqual(["warmup"]);
    expect(frames.some((f) => f.name === "error")).toBe(true);
  });

  it("never emits a free-form status string", async () => {
    const frames = await runStream();
    expect(frames.some((f) => f.name === "status")).toBe(false);
    expect(phasesOf(frames).every(isStreamPhase)).toBe(true);
  });

  it("still delivers every token and the done event", async () => {
    const frames = await runStream();
    const tokens = frames.filter((f) => f.name === "token").map((f) => f.data.text);
    expect(tokens).toEqual(["Hel", "lo"]);
    // The phase lands before the text it introduces, so the billed note never
    // arrives behind the answer it was explaining.
    const answeringAt = frames.findIndex(
      (f) => f.name === "phase" && f.data.phase === "answering",
    );
    const firstTokenAt = frames.findIndex((f) => f.name === "token");
    expect(answeringAt).toBeGreaterThan(-1);
    expect(answeringAt).toBeLessThan(firstTokenAt);
    const done = frames.find((f) => f.name === "done");
    expect(done).toBeDefined();
    expect(done!.data.billedSeconds).toBe(3);
  });
});
