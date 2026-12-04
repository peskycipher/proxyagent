import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";

// The llama-ui route authenticates through requireUser; the tests below drive
// it directly, so the session comes from this holder instead of a cookie.
const auth = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/lib/route-session", () => ({
  requireUser: async () => ({ id: auth.userId }),
  unauthorized: () => new Response("unauthorized", { status: 401 }),
}));
vi.mock("@/lib/telemetry", () => ({ track: vi.fn() }));
import { track } from "@/lib/telemetry";

// The chat route's model calls are the only thing stubbed: the credential and
// base-URL helpers stay real, so the llama-ui route resolves its upstream the
// same way production does.
const model = vi.hoisted(() => ({
  ensureModelUp: vi.fn(async () => undefined),
  modelChat: vi.fn(),
}));
vi.mock("@/lib/inference", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/inference")>();
  return { ...actual, ensureModelUp: model.ensureModelUp, modelChat: model.modelChat };
});

const enc = new TextEncoder();

function bytes(text: string): Uint8Array {
  return enc.encode(text);
}

/** An SSE line carrying one delta, the way the model server sends it. */
function sseLine(delta: Record<string, string>): string {
  return `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
}

/** A body that yields exactly these chunks, then ends. */
function bodyOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

/** A body that yields one chunk and then never ends, like a live model. */
function hangingBody(chunk: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(chunk);
    },
  });
}

/** Wait for a teardown side effect a route runs after the response body ends. */
async function settle(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise<void>((r) => setTimeout(r, 10));
  }
  throw new Error("teardown never ran");
}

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

const DB_DIR = path.join(process.cwd(), "data");
const DB_PREFIX = "test-billed-stream-";
let seq = 0;

/**
 * Drop this suite's database files, including the WAL sidecars. A leftover
 * `-wal`/`-shm` beside a deleted `.db` is a different inode pair, and sqlite
 * fails the next open with "disk I/O error".
 */
function cleanDbFiles(): void {
  if (!fs.existsSync(DB_DIR)) return;
  for (const name of fs.readdirSync(DB_DIR)) {
    if (name.startsWith(DB_PREFIX)) fs.rmSync(path.join(DB_DIR, name), { force: true });
  }
}

async function fresh() {
  vi.resetModules();
  fs.mkdirSync(DB_DIR, { recursive: true });
  // A unique path per case: an earlier registry's connection can still hold
  // the previous file, and reusing the name makes sqlite see a stale WAL.
  cleanDbFiles();
  seq += 1;
  process.env.APP_DB_PATH = path.join(DB_DIR, `${DB_PREFIX}${seq}.db`);
  const dbMod = await import("@/lib/db");
  const usersMod = await import("@/lib/users");
  const creditsMod = await import("@/lib/credits");
  const lockMod = await import("@/lib/chat/chat-lock");
  const clockMod = await import("@/lib/chat/billable-seconds");
  const mod = await import("@/lib/chat/billed-stream");
  // Loaded in the same fresh registry: the routes then share this DB handle.
  const chatRoute = await import("@/app/api/chat/route");
  const llamaRoute = await import("@/app/llama-ui/[...llamaPath]/route");
  return {
    db: await dbMod.getDb(),
    ...usersMod,
    ...creditsMod,
    ...lockMod,
    ...clockMod,
    ...mod,
    chat: chatRoute,
    llama: llamaRoute,
  };
}

afterEach(() => {
  vi.useRealTimers();
  cleanDbFiles();
  delete process.env.APP_DB_PATH;
  vi.resetModules();
});

beforeEach(() => {
  vi.resetModules();
});

describe("billedStreamGate", () => {
  const refused = (g: unknown): g is Response => g instanceof Response;
  it("refuses a second stream while the chat lock is held", async () => {
    const m = await fresh();
    const uid = await m.createUser("bs1@example.com", "password123");
    await m.acquireChatLock(uid); // other holder
    const res = await m.billedStreamGate("chat", uid);
    expect(res && refused(res) && res.status).toBe(429);
  });

  it("refuses an account with no credited seconds", async () => {
    const m = await fresh();
    const uid = await m.createUser("bs2@example.com", "password123");
    const res = await m.billedStreamGate("llamaproxy", uid);
    expect(res && refused(res) && res.status).toBe(402);
  });

  it("holds the lock and allows a funded account through", async () => {
    const m = await fresh();
    const uid = await m.createUser("bs3@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    const g = await m.billedStreamGate("chat", uid);
    expect(!refused(g) && g.balance).toBe(100);
    expect(await m.acquireChatLock(uid)).toBeNull(); // gate holds the lock
  });

});

describe("BilledStream cleanup", () => {
  it("bills model time once and releases the lock", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const m = await fresh();
    const uid = await m.createUser("bs4@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    const lease = (await m.acquireChatLock(uid))!;
    const bs = new m.BilledStream({ source: "chat", userId: uid, chatId: "chat_t", balance: 100, debitRef: "chat:t", lease });
    bs.startMetering();
    vi.advanceTimersByTime(10_000);
    const finalizes: number[] = [];
    await bs.cleanup((billed) => void finalizes.push(billed));
    expect(finalizes).toEqual([10]); // ceil(10s)
    expect(await m.balanceSeconds(uid)).toBe(90);
    expect(await m.acquireChatLock(uid)).not.toBeNull(); // lock released
    // idempotent: second cleanup neither bills nor finalizes
    await bs.cleanup((billed) => void finalizes.push(billed));
    expect(finalizes).toEqual([10]);
    expect(await m.balanceSeconds(uid)).toBe(90);
  });

  it("bills nothing for time before metering starts (warmup is free)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const m = await fresh();
    const uid = await m.createUser("bs7@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    const lease = (await m.acquireChatLock(uid))!;
    const bs = new m.BilledStream({ source: "chat", userId: uid, chatId: "chat_t", balance: 100, debitRef: "chat:t", lease });
    // Five minutes of cold-start warmup, then the upstream accepts.
    vi.advanceTimersByTime(300_000);
    bs.startMetering();
    vi.advanceTimersByTime(4_000);
    const finalizes: number[] = [];
    await bs.cleanup((billed) => void finalizes.push(billed));
    expect(finalizes).toEqual([4]); // only model time
    expect(await m.balanceSeconds(uid)).toBe(96);
  });

  it("does not let warmup consume the stop-loss budget", async () => {
    vi.useFakeTimers();
    const m = await fresh();
    const uid = await m.createUser("bs8@example.com", "password123");
    const lease = (await m.acquireChatLock(uid))!;
    const bs = new m.BilledStream({ source: "chat", userId: uid, chatId: "chat_t", balance: 3, debitRef: "chat:t", lease });
    // Three seconds of balance: a 60s cold start must not abort anything.
    vi.advanceTimersByTime(60_000);
    expect(bs.aborter.signal.aborted).toBe(false);
    bs.startMetering();
    vi.advanceTimersByTime(2_000);
    expect(bs.aborter.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1_100);
    expect(bs.aborter.signal.aborted).toBe(true);
    await bs.cleanup();
  });

  it("no meter → zero billing, teardown still releases the lock", async () => {
    const m = await fresh();
    const uid = await m.createUser("bs5@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    const lease = (await m.acquireChatLock(uid))!;
    const bs = new m.BilledStream({ source: "chat", userId: uid, chatId: "chat_t", balance: 100, debitRef: "chat:t", lease });
    const billedSeen: number[] = [];
    await bs.cleanup((billed) => void billedSeen.push(billed));
    expect(billedSeen).toEqual([0]);
    expect(await m.balanceSeconds(uid)).toBe(100);
    expect(await m.acquireChatLock(uid)).not.toBeNull();
  });

  it("stop-loss aborts when billed time outlives the starting balance", async () => {
    vi.useFakeTimers();
    const m = await fresh();
    const uid = await m.createUser("bs6@example.com", "password123");
    const lease = (await m.acquireChatLock(uid))!;
    const bs = new m.BilledStream({ source: "llamaproxy", userId: uid, chatId: "chat_t", balance: 3, debitRef: "llamaproxy:t", lease });
    expect(bs.aborter.signal.aborted).toBe(false);
    bs.startMetering();
    vi.advanceTimersByTime(3_000);
    expect(bs.aborter.signal.aborted).toBe(true);
  });
});
describe("openBilledRequest (the module behind both stream routes)", () => {
  it("refuses a second stream on the same account across routes", async () => {
    const m = await fresh();
    const uid = await m.createUser("br1@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");

    // One route opens a billed request…
    const first = await m.openBilledRequest({
      source: "chat",
      userId: uid,
      chatId: "chat_a",
      debitRef: (id) => `chat:${id}`,
    });
    expect(first).not.toBeInstanceOf(Response);

    // …and the other route is refused by the same lock, not its own.
    const second = await m.openBilledRequest({
      source: "llamaproxy",
      userId: uid,
      chatId: null,
      debitRef: (id) => `llamaproxy:${id}`,
      openThread: async () => "chat_b",
    });
    expect(second).toBeInstanceOf(Response);
    expect((second as Response).status).toBe(429);

    await (first as { cleanup: () => Promise<void> }).cleanup();
  });

  it("creates the audit thread only after the gate admits the request", async () => {
    const m = await fresh();
    const uid = await m.createUser("br2@example.com", "password123");
    // No credits: the gate refuses, so the thread callback must never run.
    let opened = 0;
    const res = await m.openBilledRequest({
      source: "llamaproxy",
      userId: uid,
      chatId: null,
      debitRef: (id) => `llamaproxy:${id}`,
      openThread: async () => {
        opened += 1;
        return "chat_should_not_exist";
      },
    });
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(402);
    expect(opened).toBe(0);
  });
});

describe("openBilledRequest failure paths", () => {
  it("releases the lease when thread creation throws", async () => {
    const m = await fresh();
    const uid = await m.createUser("br3@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");

    await expect(
      m.openBilledRequest({
        source: "llamaproxy",
        userId: uid,
        chatId: null,
        debitRef: (id) => `llamaproxy:${id}`,
        openThread: async () => {
          throw new Error("D1 down");
        },
      }),
    ).rejects.toThrow(/D1 down/);

    // The user's next send must not be refused for the lock TTL with no stream
    // running: the failed open has to have released it.
    expect(await m.renewChatLock({ userId: uid, token: "x" })).toBe(false);
    const gate = await m.billedStreamGate("chat", uid);
    expect(gate).not.toBeInstanceOf(Response);
  });
});

// ---------------------------------------------------------------------------
// The shared pump: both routes read their upstream through this one loop
// ---------------------------------------------------------------------------

describe("pumpOpenAiSse", () => {
  it("reports each delta in order and returns content only", async () => {
    const m = await fresh();
    const seen: unknown[] = [];
    const text = await m.pumpOpenAiSse(
      bodyOf([
        bytes(sseLine({ reasoning_content: "thinking" })),
        bytes(sseLine({ content: "Hel" })),
        bytes(sseLine({ content: "lo" }) + "data: [DONE]\n\n"),
      ]),
      { onDelta: (d: { content?: string; reasoning_content?: string }) => seen.push(d) },
    );
    expect(text).toBe("Hello");
    expect(seen).toEqual([
      { reasoning_content: "thinking" },
      { content: "Hel" },
      { content: "lo" },
    ]);
  });

  it("reassembles lines split across chunk boundaries", async () => {
    const m = await fresh();
    // Cut mid-JSON and mid-frame: the parser must not lose or duplicate text.
    const text = await m.pumpOpenAiSse(
      bodyOf([
        bytes('data: {"choices":[{"delta":{"content":"a b'),
        bytes('c"}}]}\n\ndata: {"choices":[{"delta":{"content":"!"}}]}\n'),
        bytes("\n"),
      ]),
    );
    expect(text).toBe("a bc!");
  });

  it("reports a read failure and still returns the content captured", async () => {
    const m = await fresh();
    const errors: string[] = [];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes(sseLine({ content: "partial" })));
      },
      pull(controller) {
        controller.error(new Error("upstream reset"));
      },
    });
    const text = await m.pumpOpenAiSse(body, {
      onError: (e: Error) => errors.push(e.message),
    });
    expect(text).toBe("partial");
    expect(errors).toEqual(["upstream reset"]);
  });

  it("stops reading when the billed stream aborts (stop-loss)", async () => {
    const m = await fresh();
    const aborter = new AbortController();
    const deltas: string[] = [];
    const reading = m.pumpOpenAiSse(
      hangingBody(bytes(sseLine({ content: "first" }))),
      {
        signal: aborter.signal,
        onDelta: (d: { content?: string }) => void deltas.push(d.content ?? ""),
      },
    );
    // The stream never ends on its own; only the abort can finish the read.
    aborter.abort();
    await expect(reading).resolves.toBe("first");
    expect(deltas).toEqual(["first"]);
  });

  it("does not report a client abort as a stream error", async () => {
    const m = await fresh();
    const aborter = new AbortController();
    // A real fetch body errors out when its request is aborted. That is the
    // user disconnecting, not a failure to tell them about.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes(sseLine({ content: "partial" })));
        aborter.signal.addEventListener("abort", () =>
          controller.error(new Error("The operation was aborted")),
        );
      },
    });
    const errors: string[] = [];
    const reading = m.pumpOpenAiSse(body, {
      signal: aborter.signal,
      onError: (e: Error) => errors.push(e.message),
    });
    aborter.abort();
    await expect(reading).resolves.toBe("partial");
    expect(errors).toEqual([]);
  });
});

describe("pipeOpenAiSse", () => {
  /** Read every byte of the piped copy. */
  async function drain(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  }

  it("forwards the body byte-identically while capturing content", async () => {
    const m = await fresh();
    // Deliberately not newline-aligned and multi-byte: a line parser that
    // rewrote the stream would change these bytes.
    const raw = enc.encode(
      sseLine({ content: "héllo" }) +
        sseLine({ reasoning_content: "hidden" }) +
        sseLine({ content: " wörld" }) +
        "data: [DONE]\n\n",
    );
    const cut = [11, 37, 60, 90].filter((i) => i < raw.length);
    const chunks: Uint8Array[] = [];
    let at = 0;
    for (const end of [...cut, raw.length]) {
      chunks.push(raw.slice(at, end));
      at = end;
    }

    const piped = m.pipeOpenAiSse(bodyOf(chunks));
    const forwarded = await drain(piped.stream);
    expect(Array.from(forwarded)).toEqual(Array.from(raw));
    expect(await piped.content).toBe("héllo wörld");
  });

  it("captures every delta in order through the observer", async () => {
    const m = await fresh();
    const seen: unknown[] = [];
    const piped = m.pipeOpenAiSse(
      bodyOf([bytes(sseLine({ content: "a" }) + sseLine({ reasoning_content: "r" }))]),
      { onDelta: (d: unknown) => seen.push(d) },
    );
    await drain(piped.stream);
    await piped.content;
    expect(seen).toEqual([{ content: "a" }, { reasoning_content: "r" }]);
  });

  it("settles its content exactly once when the consumer cancels", async () => {
    const m = await fresh();
    const piped = m.pipeOpenAiSse(
      hangingBody(bytes(sseLine({ content: "cut" }))),
    );
    const reader = piped.stream.getReader();
    await reader.read();
    await reader.cancel();
    expect(await piped.content).toBe("cut");
  });

  it("ends the copy when the billed stream aborts (stop-loss)", async () => {
    const m = await fresh();
    const aborter = new AbortController();
    const piped = m.pipeOpenAiSse(
      hangingBody(bytes(sseLine({ content: "one" }))),
      { signal: aborter.signal },
    );
    const reader = piped.stream.getReader();
    // The stream is live: one chunk forwarded, the next read never returns.
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('"one"');
    const rest = reader.read();
    aborter.abort();
    expect((await rest).done).toBe(true);
    expect(await piped.content).toBe("one");
  });
});

// ---------------------------------------------------------------------------
// The two routes, driven through the same pump
// ---------------------------------------------------------------------------

describe("/api/chat drives the shared pump", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    model.ensureModelUp.mockResolvedValue(undefined);
  });

  it("emits tokens from the reported deltas and persists content only", async () => {
    const m = await fresh();
    const uid = await m.createUser("pump1@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    auth.userId = uid;
    model.modelChat.mockResolvedValue(
      new Response(
        bodyOf([
          bytes(sseLine({ reasoning_content: "hidden" })),
          bytes(sseLine({ content: "Hel" })),
          bytes(sseLine({ content: "lo" })),
          bytes("data: [DONE]\n\n"),
        ]),
        { headers: { "content-type": "text/event-stream" } },
      ),
    );

    const res = await m.chat.POST(
      new Request("http://x/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "hi" }),
      }),
    );
    expect(res.status).toBe(200);
    const frames = parseFrames(await res.text());
    expect(frames.filter((f) => f.name === "token").map((f) => f.data.text)).toEqual([
      "Hel",
      "lo",
    ]);

    const row = await m.db.get<{ content: string }>(
      "SELECT content FROM messages WHERE role = 'assistant'",
    );
    expect(row?.content).toBe("Hello");
  });

  it("aborts the upstream read at the starting balance (stop-loss)", async () => {
    const m = await fresh();
    const uid = await m.createUser("pump2@example.com", "password123");
    // One credited second: the stop-loss fires 1s after the stream opens.
    await m.credit(uid, 1, "purchase:t");
    auth.userId = uid;
    const upstream = hangingBody(bytes(sseLine({ content: "tick" })));
    model.modelChat.mockResolvedValue(
      new Response(upstream, { headers: { "content-type": "text/event-stream" } }),
    );

    const res = await m.chat.POST(
      new Request("http://x/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "hi" }),
      }),
    );
    // The pump's signal is the billed stream's aborter: when it fires, the
    // hanging body is cancelled and the response body ends (done frame).
    const frames = parseFrames(await res.text());
    expect(frames.find((f) => f.name === "done")).toBeDefined();
    // A stop-loss is the billing cap doing its job, not a failure: the user
    // must not be told the connection broke.
    expect(frames.some((f) => f.name === "error")).toBe(false);
    expect(frames.filter((f) => f.name === "token").map((f) => f.data.text)).toEqual([
      "tick",
    ]);
    // Never bills past the starting balance, and never overdraws.
    const balance = await m.balanceSeconds(uid);
    expect(balance).toBeGreaterThanOrEqual(0);
    expect(balance).toBeLessThanOrEqual(1);
    expect(await m.acquireChatLock(uid)).not.toBeNull(); // lock released once
  });

  it("aborts the upstream and tears down once when the client disconnects", async () => {
    const m = await fresh();
    const uid = await m.createUser("pump6@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    auth.userId = uid;
    let upstreamAborted = false;
    model.modelChat.mockImplementation(async (_h: unknown, s: AbortSignal) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes(sseLine({ content: "partial" })));
          s.addEventListener("abort", () => {
            upstreamAborted = true;
            controller.error(new Error("The operation was aborted"));
          });
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });

    const res = await m.chat.POST(
      new Request("http://x/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "hi" }),
      }),
    );
    const reader = res.body!.getReader();
    await reader.read(); // the first token frame reached the client
    await reader.cancel(); // the browser goes away mid-stream

    // The route's cancel aborts the model request, and the same teardown runs
    // once: the lock is free, the stream's seconds are billed, and the
    // completion is recorded even though the tab is gone.
    await settle(async () => (await m.acquireChatLock(uid)) !== null);
    expect(upstreamAborted).toBe(true);
    expect(await m.balanceSeconds(uid)).toBe(99);
    const completed = vi
      .mocked(track)
      .mock.calls.filter(([event]) => event === "chat.completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]![1]).toMatchObject({ "app.chat.billed_seconds": 1 });
  });
});

describe("llama-ui passthrough drives the same pump", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.LLAMA_SERVER_URL = "https://llama.test";
    process.env.LLAMA_MODEL_ID = "m";
  });
  afterEach(() => {
    delete process.env.LLAMA_SERVER_URL;
    delete process.env.LLAMA_MODEL_ID;
    vi.unstubAllGlobals();
  });

  it("forwards bytes identically and persists only content deltas", async () => {
    const m = await fresh();
    const uid = await m.createUser("pump3@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    auth.userId = uid;
    const raw = enc.encode(
      sseLine({ content: "héy" }) +
        sseLine({ reasoning_content: "ignore me" }) +
        sseLine({ content: "!" }) +
        "data: [DONE]\n\n",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(bodyOf([raw.slice(0, 13), raw.slice(13)]), {
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    );

    const res = await m.llama.POST(
      new Request("https://app.test/llama-ui/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
      }),
      { params: Promise.resolve({ llamaPath: ["v1", "chat", "completions"] }) },
    );
    expect(res.status).toBe(200);
    expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual(
      Array.from(raw),
    );

    // Teardown runs after the body ends; the audit row carries the answer only.
    await settle(async () => {
      const row = await m.db.get<{ content: string }>(
        "SELECT content FROM messages WHERE role = 'assistant'",
      );
      return row?.content === "héy!";
    });
    const rows = await m.db.all<{ content: string }>(
      "SELECT content FROM messages WHERE role = 'assistant'",
    );
    expect(rows.map((r) => r.content)).toEqual(["héy!"]);
    expect(await m.acquireChatLock(uid)).not.toBeNull(); // released after teardown
  });

  it("aborts a hanging upstream at the starting balance (stop-loss)", async () => {
    const m = await fresh();
    const uid = await m.createUser("pump4@example.com", "password123");
    await m.credit(uid, 1, "purchase:t");
    auth.userId = uid;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(hangingBody(bytes(sseLine({ content: "tick" }))), {
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    );

    const res = await m.llama.POST(
      new Request("https://app.test/llama-ui/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
      }),
      { params: Promise.resolve({ llamaPath: ["v1", "chat", "completions"] }) },
    );
    // The body ends on its own only because the stop-loss cancelled it.
    const forwarded = await res.text();
    expect(forwarded).toContain('"tick"');
    await settle(async () => {
      const row = await m.db.get<{ content: string }>(
        "SELECT content FROM messages WHERE role = 'assistant'",
      );
      return row?.content === "tick";
    });
    expect(await m.balanceSeconds(uid)).toBeGreaterThanOrEqual(0);
    // Released by exactly one teardown: the lock is free afterwards.
    expect(await m.acquireChatLock(uid)).not.toBeNull();
  });

  it("tears down and persists once when the client cancels mid-stream", async () => {
    const m = await fresh();
    const uid = await m.createUser("pump5@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    auth.userId = uid;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(hangingBody(bytes(sseLine({ content: "half" }))), {
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    );

    const res = await m.llama.POST(
      new Request("https://app.test/llama-ui/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
      }),
      { params: Promise.resolve({ llamaPath: ["v1", "chat", "completions"] }) },
    );
    const reader = res.body!.getReader(); // chunk already buffered by the pump
    await reader.read(); // the passthrough delivered its first bytes
    await reader.cancel(); // the browser navigating away

    // A dropped client must not skip teardown: the lock is released, the
    // stream's seconds are billed, and the text captured before the cancel is
    // written exactly once.
    await settle(async () => (await m.acquireChatLock(uid)) !== null);
    expect(await m.balanceSeconds(uid)).toBe(99);
    const rows = await m.db.all<{ content: string }>(
      "SELECT content FROM messages WHERE role = 'assistant'",
    );
    expect(rows.map((r) => r.content)).toEqual(["half"]);
  });
});
