import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Stream leases, exercised through the Durable Object that runs them.
 *
 * The rule has one implementation: prefixed storage keys, a 90 s TTL, renew
 * only for a stream that exists, and an alarm sweep with a strict-greater
 * expiry test. A separate `LeaseRegistry` class used to mirror this rule and
 * was the only version under test, while production ran the other one.
 *
 * The fake context is the same shape the transient test uses, with the two
 * pieces the alarm path needs: `list({ prefix })` and an assertable
 * `setAlarm`.
 */

vi.mock("cloudflare:workers", () => {
  class DurableObjectStub {
    constructor(public ctx: unknown, public env: unknown) {}
  }
  return { DurableObject: DurableObjectStub };
});

vi.mock("@/lib/pod/backend", () => ({
  getPod: vi.fn(),
  startPod: vi.fn(),
  stopPod: vi.fn(),
  isConflict: vi.fn(() => false),
  llamaHealthy: vi.fn(),
}));

// The alarm returns early unless the shared pod has a lifecycle. These tests
// are about lease bookkeeping, so the provider gate is held open.
vi.mock("@/lib/provider", () => ({ hasSharedLifecycle: () => true }));

import { PodController } from "@/lib/pod/PodController";
import { stopPod } from "@/lib/pod/backend";
import { STREAM_LEASE_TTL_MS } from "@/lib/pod/logic";

function fakeCtx() {
  const map = new Map<string, unknown>();
  const setAlarm = vi.fn(async (_at: number) => {});
  return {
    storage: {
      get: async (k: string) => map.get(k),
      put: async (k: string, v: unknown) => void map.set(k, v),
      delete: async (k: string) => void map.delete(k),
      list: async ({ prefix }: { prefix?: string } = {}) =>
        new Map(
          [...map.entries()].filter(([k]) => (prefix ? k.startsWith(prefix) : true)),
        ) as unknown as Map<string, unknown>,
      getAlarm: async () => null,
      setAlarm,
      deleteAlarm: async () => {},
    },
    waitUntil: () => {},
    blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
    keys: () => [...map.keys()],
  };
}

const LEASE = (userId: string) => `lease:${userId}`;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("PodController stream leases", () => {
  it("begin records an expiry one TTL ahead", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const ctx = fakeCtx();
    const c = new PodController(ctx as never, {});

    await c.beginStream("u1");

    const entries = [...(await ctx.storage.list({ prefix: "lease:" })).entries()];
    const expiresAt = entries.find(([k]) => k === LEASE("u1"))?.[1];
    expect(expiresAt).toBe(1_000 + STREAM_LEASE_TTL_MS);
  });

  it("renew extends a stream that exists", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const ctx = fakeCtx();
    const c = new PodController(ctx as never, {});

    await c.beginStream("u1");
    vi.setSystemTime(5_000);
    await c.renewStream("u1");

    const expiresAt = (await (ctx.storage.get(LEASE("u1")) as Promise<number>)) as number;
    expect(expiresAt).toBe(5_000 + STREAM_LEASE_TTL_MS);
  });

  it("renew for an unknown stream writes nothing", async () => {
    const ctx = fakeCtx();
    const c = new PodController(ctx as never, {});

    await c.renewStream("ghost");

    expect(ctx.keys()).not.toContain(LEASE("ghost"));
  });

  it("end deletes the lease", async () => {
    const ctx = fakeCtx();
    const c = new PodController(ctx as never, {});

    await c.beginStream("u1");
    await c.endStream("u1");

    expect(ctx.keys()).not.toContain(LEASE("u1"));
  });
});

describe("PodController alarm sweep", () => {
  it("keeps an unexpired lease and re-arms", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const ctx = fakeCtx();
    const c = new PodController(ctx as never, {});
    await c.beginStream("u1");

    // Still inside the TTL, so the lease counts as live and the sweep keeps it.
    vi.setSystemTime(1_000 + STREAM_LEASE_TTL_MS - 1);
    await c.alarm();

    expect(ctx.keys()).toContain(LEASE("u1"));
    expect(ctx.storage.setAlarm).toHaveBeenCalled();
    expect(stopPod).not.toHaveBeenCalled();
  });

  it("deletes a lease exactly at its expiry, because the test is strict", async () => {
    // The boundary the deleted class pinned: expiry is exclusive.
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const ctx = fakeCtx();
    const c = new PodController(ctx as never, {});
    await c.beginStream("u1");

    vi.setSystemTime(1_000 + STREAM_LEASE_TTL_MS);
    await c.alarm();

    expect(ctx.keys()).not.toContain(LEASE("u1"));
  });

  it("a live lease outranks the idle window", async () => {
    // A stream that stopped emitting chunks is still connected; the pod must
    // not be stopped underneath it however long the idle window is.
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const ctx = fakeCtx();
    const c = new PodController(ctx as never, {});
    await c.touchActivity();
    await c.beginStream("u1");

    vi.setSystemTime(1_000 + 10 * 60_000); // well past the idle timeout
    // Still connected, so it renewed on its 30 s heartbeat; the sweep counts it
    // as live and the idle stop must lose to it.
    await c.renewStream("u1");
    await c.alarm();

    expect(stopPod).not.toHaveBeenCalled();
    expect(ctx.storage.setAlarm).toHaveBeenCalled();
  });
});
