import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// warmModelOnChatLanding must never block or reject the login path: successful
// warmups and warmup failures both land in telemetry, and the in-flight
// promise is attached to the worker ctx when one exists.

vi.mock("@/lib/pod", () => ({
  ensurePodUp: vi.fn(),
  ensureLlamaHealthy: vi.fn(),
  touchPodActivity: vi.fn(),
  beginPodStream: vi.fn(),
  renewPodStream: vi.fn(),
  endPodStream: vi.fn(),
}));

vi.mock("@/lib/vast", () => ({
  // Mirrors the real gate: a vast instance is only "configured" when the
  // provider is not modal and both VAST_* names are set. Hardcoding false here
  // silently sent every warmup down the health-only branch.
  configured: () =>
    process.env.MODEL_PROVIDER !== "modal" &&
    !!process.env.VAST_API_KEY &&
    !!process.env.VAST_INSTANCE_ID,
  llamaBase: vi.fn(async () => "http://llama.test"),
  getPod: vi.fn(),
  startPod: vi.fn(),
  stopPod: vi.fn(),
  isConflict: () => false,
  llamaHealthy: vi.fn(async () => true),
}));

type WaitUntilFn = (p: Promise<unknown>) => void;
let waitUntil: WaitUntilFn | undefined;
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => ({ ctx: { waitUntil } }),
}));

vi.mock("@/lib/telemetry", () => ({ track: vi.fn() }));

import { warmModelOnChatLanding } from "@/lib/inference";
import { ensurePodUp } from "@/lib/pod";
import { track } from "@/lib/telemetry";

describe("warmModelOnChatLanding", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The shared-lifecycle branch: direct provider with a vast instance named.
    // Without VAST_* the warmup only polls health and never starts a pod, so
    // the lifecycle assertions below would have nothing to observe.
    process.env.MODEL_PROVIDER = "direct";
    process.env.VAST_API_KEY = "k";
    process.env.VAST_INSTANCE_ID = "1";
    waitUntil = (p) => p.catch(() => undefined);
  });
  afterEach(() => {
    delete process.env.MODEL_PROVIDER;
    delete process.env.VAST_API_KEY;
    delete process.env.VAST_INSTANCE_ID;
    waitUntil = undefined;
  });

  /** warmModelOnChatLanding is fire-and-forget; await the attached promise. */
  async function settle(): Promise<void> {
    let done: () => void = () => undefined;
    // Re-attach via the same mock ctx: flush microtasks until track fired.
    for (let i = 0; i < 50; i++) {
      await new Promise<void>((r) => setTimeout(r, 10));
      if (vi.mocked(track).mock.calls.length > 0) done = () => undefined;
      if (done !== undefined && vi.mocked(track).mock.calls.length > 0) break;
    }
    return done();
  }

  it("completes and tracks a post-login warmup", async () => {
    vi.mocked(ensurePodUp).mockResolvedValue(undefined);
    expect(() => warmModelOnChatLanding()).not.toThrow();
    await settle();
    expect(vi.mocked(ensurePodUp).mock.calls.length).toBeGreaterThan(0);
    expect(track).toHaveBeenCalledWith("pod.post_login_warmup_complete", {
      "app.pod.warmup_trigger": "chat_landing",
    });
  });

  it("tracks warmup failures without rejecting the chat page render", async () => {
    vi.mocked(ensurePodUp).mockRejectedValue(new Error("pod is in ERROR state — check the provider console"));
    expect(() => warmModelOnChatLanding()).not.toThrow();
    await settle();
    expect(track).toHaveBeenCalledWith("pod.post_login_warmup_failed", {
      "app.pod.warmup_trigger": "chat_landing",
      "app.pod.error": "pod is in ERROR state — check the provider console",
    });
  });

  it("survives a missing worker execution context (next dev)", async () => {
    waitUntil = undefined;
    vi.mocked(ensurePodUp).mockImplementation(() => new Promise(() => undefined)); // never settles
    expect(() => warmModelOnChatLanding()).not.toThrow();
    expect(vi.mocked(ensurePodUp).mock.calls.length).toBeGreaterThan(0);
  });
});