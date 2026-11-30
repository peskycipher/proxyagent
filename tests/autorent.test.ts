import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";

const TMP = path.join(process.cwd(), "data", "test-autorent.db");

/**
 * Auto-rent hook tests (slice OPR.99.0.2.1). Real sqlite, real purchases; the
 * Durable-Object control layer is mocked at its seam (gpuControl.start) — the
 * hook's contract is exactly what it passes to that call and when it declines.
 * gpuRentalsEnabled is faked per-test through the module mock below.
 */

// Mutable per the current test; the factory defers reads so resetModules +
// dynamic imports still see the active fakes.
const fakeStart = vi.fn<() => Promise<unknown>>();
const fakeRentals = { enabled: true };
const storeState = { failRead: false };

vi.mock("@/lib/gpu/control", () => ({
  gpuControl: {
    start: (...args: unknown[]) => fakeStart(...(args as [])) as Promise<unknown>,
    status: vi.fn(),
    stop: vi.fn(),
    touch: vi.fn(),
  },
}));

vi.mock("@/lib/gpu/store", async (importOriginal) => {
  // Partial mock: pod rows stay real; the read is failable to cover the
  // post-confirmation containment (a D1 failure must not throw upward).
  const actual = await importOriginal<typeof import("@/lib/gpu/store")>();
  return {
    ...actual,
    getPodRow: async (...args: Parameters<typeof actual.getPodRow>) => {
      if (storeState.failRead) throw new Error("D1 unavailable");
      return actual.getPodRow(...args);
    },
  };
});

vi.mock("@/lib/gpu/provision", async (importOriginal) => {
  // Partial mock: only the rentals gate and the rate source are faked —
  // these tests price cluster purchases at a fixed live rate ($1.60/h × 1.2
  // = 192 cents, what the market stub would return) so createPurchase keeps
  // inserting; the hook's contract is what it passes to gpuControl.start.
  const actual = await importOriginal<typeof import("@/lib/gpu/provision")>();
  return {
    ...actual,
    gpuRentalsEnabled: () => fakeRentals.enabled,
    quoteCluster: async () => ({
      clusterId: "rtx4090x4",
      rateCents: 192,
      packs: [
        { hours: 1, discount: 0, cents: 192 },
        { hours: 3, discount: 0, cents: 576 },
        { hours: 6, discount: 0, cents: 1152 },
        { hours: 12, discount: 0, cents: 2304 },
        { hours: 24, discount: 0.05, cents: 4378 },
        { hours: 72, discount: 0.1, cents: 12442 },
        { hours: 120, discount: 0.15, cents: 19584 },
      ],
      rentable: true,
    }),
  };
});

async function fresh() {
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  process.env.APP_DB_PATH = TMP;
  const db = await import("@/lib/db");
  const users = await import("@/lib/users");
  const purchases = await import("@/lib/purchases");
  const { putPodRow, getPodRow, gpuBalance } = await import("@/lib/gpu/store");
  const { maybeAutoRent, fireAutoRent } = await import("@/lib/gpu/autorent");
  return { purchases, users, putPodRow, getPodRow, gpuBalance, maybeAutoRent, fireAutoRent, getDb: db.getDb };
}

afterEach(() => {
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  delete process.env.APP_DB_PATH;
  fakeStart.mockReset();
  fakeRentals.enabled = true;
  storeState.failRead = false;
});

describe("maybeAutoRent", () => {
  beforeEach(() => {
    fakeRentals.enabled = true;
  });

  it("auto-rents a confirmed cluster pack with the buyer's selected model", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("a@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 6, "btc", "n", "rtx4090x4", "mymodel", true);
    fakeStart.mockResolvedValue({ ok: true, status: { state: "starting", clusterId: "rtx4090x4", instanceId: 7 } });
    await m.maybeAutoRent(p);
    expect(fakeStart).toHaveBeenCalledWith(uid, "rtx4090x4", "mymodel");
    expect(fakeStart).toHaveBeenCalledTimes(1);
  });

  it("falls back to the cluster default when no model was selected", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("b@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 6, "btc", "n", "rtx4090x4", undefined, true);
    fakeStart.mockResolvedValue({ ok: true, status: { state: "starting" } });
    await m.maybeAutoRent(p);
    expect(fakeStart).toHaveBeenCalledWith(uid, "rtx4090x4", undefined);
  });

  it("does nothing for shared-pool purchases (no cluster)", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("c@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 24, "btc");
    await m.maybeAutoRent(p);
    expect(fakeStart).not.toHaveBeenCalled();
  });

  it("does not start a box when the buyer did not opt in", async () => {
    // Buying hours used to begin billing an instance nobody asked to run.
    // Now the pack banks and Chat -> My GPU's Start button begins the rental.
    const m = await fresh();
    const uid = await m.users.createUser("optout@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 6, "btc", "n", "rtx4090x4", undefined, false);
    await m.purchases.confirmPurchase(p.id, "uuid-i");
    await m.maybeAutoRent(p);
    expect(fakeStart).not.toHaveBeenCalled();
    // Confirmation credits the cluster balance itself; only the automatic
    // start is withheld, so the hours remain spendable from the Start button.
    expect(await m.gpuBalance(uid, "rtx4090x4")).toBe(6 * 3600);
  });

  it("does nothing when GPU rentals are not enabled", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("d@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 6, "btc", "n", "rtx4090x4", undefined, true);
    fakeRentals.enabled = false;
    await m.maybeAutoRent(p);
    expect(fakeStart).not.toHaveBeenCalled();
  });

  it("a running rental on a DIFFERENT cluster is never auto-destroyed", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("e@example.com", "password123");
    await m.putPodRow(uid, {
      cluster_id: "otherclus",
      instance_id: 3,
      state: "running",
      endpoint: "1.1.1.1:80",
      api_key: "k",
      model_id: null,
      billed_upto: Date.now(),
      last_activity_at: Date.now(),
    });
    const p = await m.purchases.createPurchase(uid, 6, "btc", "n", "rtx4090x4", undefined, true);
    await m.maybeAutoRent(p);
    expect(fakeStart).not.toHaveBeenCalled();
  });

  it("a rental failure after confirmation does not throw — seconds stay banked", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("f@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 6, "btc", "n", "rtx4090x4", "mymodel", true);
    fakeStart.mockResolvedValue({ ok: false, error: "no rentable offers for rtx4090x4" });
    await expect(m.maybeAutoRent(p)).resolves.toBeUndefined();
  });

  it("a pod-row read failure does not throw and does not start (unknown state)", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("h@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 6, "btc", "n", "rtx4090x4", "mymodel", true);
    storeState.failRead = true;
    await expect(m.maybeAutoRent(p)).resolves.toBeUndefined();
    expect(fakeStart).not.toHaveBeenCalled();
  });
});

describe("fireAutoRent", () => {
  it("re-reads the purchase, auto-rents it, and completes without a cloudflare context", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("g@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 6, "btc", "n", "rtx4090x4", "pickedmodel", true);
    fakeStart.mockResolvedValue({ ok: true, status: { state: "starting" } });
    await m.fireAutoRent(uid, p.id);
    expect(fakeStart).toHaveBeenCalledWith(uid, "rtx4090x4", "pickedmodel");
  });

  it("unknown purchase id is a no-op", async () => {
    const m = await fresh();
    await expect(m.fireAutoRent("u0", "pur_missing")).resolves.toBeUndefined();
    expect(fakeStart).not.toHaveBeenCalled();
  });

  it("a purchase re-read failure does not throw through the caller", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("i@example.com", "password123");
    const p = await m.purchases.createPurchase(uid, 6, "btc", "n", "rtx4090x4", undefined, true);
    await (await m.getDb()).run("DROP TABLE purchases");
    await expect(m.fireAutoRent(uid, p.id)).resolves.toBeUndefined();
    expect(fakeStart).not.toHaveBeenCalled();
  });
});