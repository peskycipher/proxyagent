import { describe, it, expect, afterEach, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";

const TMP = path.join(process.cwd(), "data", "test-rental-policy.db");

async function fresh() {
  vi.resetModules();
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  process.env.APP_DB_PATH = TMP;
  const { getDb } = await import("@/lib/db");
  const users = await import("@/lib/users");
  const store = await import("@/lib/gpu/store");
  const lifecycle = await import("@/lib/gpu/lifecycle");
  return { db: await getDb(), users, store, lifecycle };
}

afterEach(() => {
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  delete process.env.APP_DB_PATH;
  vi.resetModules();
});

/**
 * The rental policy exercised through its port. No network, no offered-models
 * table, no vast client: a fixture stands in for the far side, which is what
 * the split exists for.
 */
function fixturePort() {
  const calls = { created: 0, destroyed: 0, inspected: 0 };
  return {
    calls,
    port: {
      create: async () => {
        calls.created += 1;
        return 900 + calls.created;
      },
      inspect: async () => {
        calls.inspected += 1;
        return { curState: "running", publicIp: "10.0.0.1", servePort: 8080 };
      },
      destroy: async () => {
        calls.destroyed += 1;
      },
      healthy: async () => true,
      modelFor: async () => ({
        id: "m1",
        name: "Fixture Model",
        hfRepo: null,
        config: null,
        clusterIds: ["rtx4090x4"],
        removable: false,
      }),
      servedName: async () => "Fixture Model",
      weightFiles: async () => [],
    },
  };
}

describe("rental policy through the port", () => {
  it("starts, bills uptime, and destroys on idle — all against the fixture", async () => {
    const { users, store, lifecycle } = await fresh();
    const uid = await users.createUser("rp1@example.com", "password123");
    await store.creditGpu(uid, "rtx4090x4", 3600, "test");
    const { port, calls } = fixturePort();

    const started = await lifecycle.startGpuPod(uid, "rtx4090x4", undefined, port);
    expect(started.state).toBe("starting");
    expect(started.balanceSeconds).toBe(3600);
    expect(calls.created).toBe(1);

    // A tick learns the endpoint and bills for the elapsed window.
    const row = await store.getPodRow(uid);
    await store.putPodRow(uid, { billed_upto: Date.now() - 30_000 });
    const ticked = await lifecycle.reconcileGpuPod(uid, port);
    expect(ticked.state).toBe("running");
    expect(ticked.endpoint).toBe("10.0.0.1:8080");
    expect(ticked.balanceSeconds).toBeLessThan(3600);
    expect(row?.instance_id).toBeDefined();
    expect(calls.destroyed).toBe(0);

    // Past the idle window, the same port tears the rental down.
    await store.putPodRow(uid, { last_activity_at: Date.now() - 24 * 3600_000 });
    const idled = await lifecycle.reconcileGpuPod(uid, port);
    expect(idled.state).toBe("off");
    expect(calls.destroyed).toBe(1);
  });

  it("exhausted balance destroys rather than letting the rental run unpaid", async () => {
    const { users, store, lifecycle } = await fresh();
    const uid = await users.createUser("rp2@example.com", "password123");
    await store.creditGpu(uid, "rtx4090x4", 10, "test");
    const { port, calls } = fixturePort();

    await lifecycle.startGpuPod(uid, "rtx4090x4", undefined, port);
    await store.putPodRow(uid, { billed_upto: Date.now() - 60_000 });
    const ticked = await lifecycle.reconcileGpuPod(uid, port);

    expect(ticked.state).toBe("off");
    expect(calls.destroyed).toBe(1);
    expect(await store.gpuBalance(uid, "rtx4090x4")).toBe(0);
  });
});
