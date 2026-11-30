import { afterEach, describe, expect, it } from "vitest";
import { activeProvider, hasSharedLifecycle } from "@/lib/provider";

// Provider choice drives real provider lifecycles (start/stop of rented
// instances), so its two failure modes must stay loud:
// - an unrecognized MODEL_PROVIDER throws instead of guessing;
// - Modal never gains a pod lifecycle from leftover VAST_* secrets.
const KEYS = ["MODEL_PROVIDER", "VAST_API_KEY", "VAST_INSTANCE_ID"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

function setEnv(env: Partial<Record<(typeof KEYS)[number], string>>) {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
}

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("activeProvider", () => {
  it("honors each explicit provider", () => {
    for (const p of ["modal", "direct"] as const) {
      setEnv({ MODEL_PROVIDER: p });
      expect(activeProvider()).toBe(p);
    }
  });

  it("throws on an unrecognized provider instead of selecting one", () => {
    setEnv({ MODEL_PROVIDER: "Modal" });
    expect(() => activeProvider()).toThrow(/must be one of direct, modal/);
  });

  it("rejects the removed runpod provider rather than silently falling back", () => {
    // A deployment still naming runpod must fail loudly, not serve from a
    // provider whose pod no longer exists.
    setEnv({ MODEL_PROVIDER: "runpod" });
    expect(() => activeProvider()).toThrow(/must be one of direct, modal/);
  });

  it("defaults to direct with no explicit provider", () => {
    setEnv({});
    expect(activeProvider()).toBe("direct");
  });
});

describe("hasSharedLifecycle", () => {
  const VAST = { VAST_API_KEY: "k", VAST_INSTANCE_ID: "1" };

  it("is true for a vast-configured direct deployment", () => {
    setEnv({ MODEL_PROVIDER: "direct", ...VAST });
    expect(hasSharedLifecycle()).toBe(true);
  });

  it("stays false for modal even with leftover VAST_* secrets", () => {
    setEnv({ MODEL_PROVIDER: "modal", ...VAST });
    expect(hasSharedLifecycle()).toBe(false);
  });

  it("stays false for a static direct endpoint (no vast instance)", () => {
    setEnv({ MODEL_PROVIDER: "direct" });
    expect(hasSharedLifecycle()).toBe(false);
  });
});
