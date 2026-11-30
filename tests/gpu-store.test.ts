import { describe, it, expect, beforeEach, afterEach } from "vitest";
import path from "node:path";
import fs from "node:fs";
import { vi } from "vitest";

const TMP = path.join(process.cwd(), "data", "test-gpu-store.db");

// Rebuild a fresh module instance per test with a temp DB (same pattern as
// tests/credits.test.ts). The vast provision module is mocked: these tests
// exercise the billing math, never the network.
async function fresh() {
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  process.env.APP_DB_PATH = TMP;
  const dbMod = await import("@/lib/db");
  const usersMod = await import("@/lib/users");
  const storeMod = await import("@/lib/gpu/store");
  const lifecycleMod = await import("@/lib/gpu/lifecycle");
  return { db: await dbMod.getDb(), ...usersMod, ...storeMod, ...lifecycleMod };
}

afterEach(() => {
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  delete process.env.APP_DB_PATH;
  vi.useRealTimers();
});

const CLUSTER = "rtx4090x4";

// The vast provision module is mocked for the whole file (hoisted): these
// tests exercise the billing math, never the network.
vi.mock("@/lib/gpu/provision", () => ({
  gpuRentalsEnabled: () => true,
  searchOffers: vi.fn(),
  selectLiveOffer: vi.fn(async () => null),
  quoteCluster: vi.fn(async (clusterId: string) => ({ clusterId, rateCents: null, packs: null, rentable: false })),
  createInstance: vi.fn(),
  destroyInstance: vi.fn(),
  getInstance: vi.fn(async () => ({
    curState: "running",
    publicIp: "1.2.3.4",
    servePort: 12345,
  })),
  instanceHealthy: vi.fn(async () => true),
}));

describe("gpu store billing", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("debits uptime clamped at the balance, with an audit ledger row", async () => {
    const m = await fresh();
    const uid = await m.createUser("a@example.com", "password123");
    await m.creditGpu(uid, CLUSTER, 100, "pur-1");
    expect(await m.debitGpu(uid, CLUSTER, 30, "gpu:test:instance:1")).toBe(30);
    expect(await m.gpuBalance(uid, CLUSTER)).toBe(70);
    // A tick longer than the balance bills exactly what was left.
    expect(await m.debitGpu(uid, CLUSTER, 500, "gpu:test:instance:1")).toBe(70);
    expect(await m.gpuBalance(uid, CLUSTER)).toBe(0);
    const txns = await m.db.all<{ delta_seconds: number; reason: string }>(
      "SELECT delta_seconds, reason FROM credit_txns WHERE user_id = ? ORDER BY created_at",
      uid,
    );
    expect(txns.map((t) => t.delta_seconds)).toEqual([100, -30, -70]);
    expect(txns.map((t) => t.reason)).toEqual(["gpu_purchase", "gpu_uptime", "gpu_uptime"]);
  });

  it("returns 0 when a concurrent debit already took the balance (guarded write)", async () => {
    const m = await fresh();
    const uid = await m.createUser("b@example.com", "password123");
    await m.creditGpu(uid, CLUSTER, 50, "pur-1");
    // First debit wins the whole balance; the second's guarded UPDATE no-ops
    // instead of driving the balance negative (CHECK would throw).
    expect(await m.debitGpu(uid, CLUSTER, 50, "gpu:test:instance:1")).toBe(50);
    expect(await m.debitGpu(uid, CLUSTER, 50, "gpu:test:instance:1")).toBe(0);
    expect(await m.gpuBalance(uid, CLUSTER)).toBe(0);
  });
});

describe("reconcileGpuPod uptime billing (units regression)", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("advances the billing clock by billed seconds, not milliseconds", async () => {
    const m = await fresh();
    const uid = await m.createUser("c@example.com", "password123");
    await m.creditGpu(uid, CLUSTER, 3600, "pur-1");

    // A rental that started 30s ago: 100s of paid time left on the clock.
    const t0 = Date.now() - 30_000;
    await m.putPodRow(uid, {
      cluster_id: CLUSTER,
      instance_id: 1,
      state: "running",
      endpoint: "1.2.3.4:12345",
      api_key: "k",
      billed_upto: t0,
      last_activity_at: Date.now(),
    });

    const status = await m.reconcileGpuPod(uid);
    expect(status.state).toBe("running");

    // Exactly one 30s debit, and the clock moved 30 SECONDS forward.
    const row = await m.db.get<{ billed_upto: number; balance_seconds: number }>(
      "SELECT p.billed_upto, g.balance_seconds FROM user_pods p JOIN gpu_balances g ON g.user_id = p.user_id AND g.cluster_id = p.cluster_id WHERE p.user_id = ?",
      uid,
    );
    expect(row?.balance_seconds).toBe(3570); // 3600 - 30
    expect(row?.billed_upto).toBe(t0 + 30_000);

    // A second tick 30s later bills the NEXT window, not a re-bill of the first.
    vi.setSystemTime(Date.now() + 30_000);
    await m.reconcileGpuPod(uid);
    const row2 = await m.db.get<{ billed_upto: number; balance_seconds: number }>(
      "SELECT p.billed_upto, g.balance_seconds FROM user_pods p JOIN gpu_balances g ON g.user_id = p.user_id AND g.cluster_id = p.cluster_id WHERE p.user_id = ?",
      uid,
    );
    expect(row2?.balance_seconds).toBe(3540); // one more 30s window
    expect(row2?.billed_upto).toBe(t0 + 60_000);
  });
});