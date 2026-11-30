import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// warmModelOnChatLanding must never block or reject the page render: a
// successful warmup and a failed one both land in telemetry, and the in-flight
// promise is attached to the worker ctx when one exists. Inference runs on
// Modal, so the warmup is a health poll against LLAMA_SERVER_URL.

type WaitUntilFn = (p: Promise<unknown>) => void;
let waitUntil: WaitUntilFn | undefined;
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => ({ ctx: { waitUntil } }),
}));

vi.mock("@/lib/telemetry", () => ({ track: vi.fn() }));

import { warmModelOnChatLanding } from "@/lib/inference";
import { track } from "@/lib/telemetry";

describe("warmModelOnChatLanding", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.LLAMA_SERVER_URL = "https://llama.test";
    waitUntil = (p) => p.catch(() => undefined);
  });
  afterEach(() => {
    delete process.env.LLAMA_SERVER_URL;
    delete process.env.POD_WARMUP_TIMEOUT_SECONDS;
    vi.unstubAllGlobals();
    waitUntil = undefined;
  });

  /** warmModelOnChatLanding is fire-and-forget; wait for its telemetry line. */
  async function settle(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      await new Promise<void>((r) => setTimeout(r, 10));
      if (vi.mocked(track).mock.calls.length > 0) return;
    }
  }

  it("completes and tracks a chat-landing warmup", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ status: "ok" }), { status: 200 })),
    );
    expect(() => warmModelOnChatLanding()).not.toThrow();
    await settle();
    expect(track).toHaveBeenCalledWith("model.post_login_warmup_complete", {
      "app.model.warmup_trigger": "chat_landing",
    });
  });

  it("tracks warmup failures without rejecting the chat page render", async () => {
    // Unreachable backend plus an already-expired window: the poll reports
    // failure instead of polling for the production five minutes.
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("connection refused"); }));
    process.env.POD_WARMUP_TIMEOUT_SECONDS = "-1";
    expect(() => warmModelOnChatLanding()).not.toThrow();
    await settle();
    expect(track).toHaveBeenCalledWith(
      "model.post_login_warmup_failed",
      expect.objectContaining({ "app.model.warmup_trigger": "chat_landing" }),
    );
  });

  it("survives a missing worker execution context (next dev)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ status: "ok" }), { status: 200 })),
    );
    waitUntil = undefined;
    expect(() => warmModelOnChatLanding()).not.toThrow();
    await settle();
  });
});
