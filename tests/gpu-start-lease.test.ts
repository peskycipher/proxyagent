import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";

const TMP = path.join(process.cwd(), "data", "test-gpu-lease.db");

/**
 * Per-user start-lease tests (qitem-20261021194353: no duplicate Vast rentals
 * from distinct concurrent purchases). Real sqlite, real lifecycle; the vast
 * provision layer is mocked at its seam — createInstance is a controllable
 * deferred so the create stays in flight while the second purchase races in,
 * with `destroyInstance` as a spy to prove nothing tracked is destroyed.
 */

const fakeCreate = vi.fn();
const fakeDestroy = vi.fn();

vi.mock("@/lib/gpu/provision", async (importOriginal) => {
  // Partial mock: the catalog/pricing stays real (createPurchase prices here);
  // only the provision calls are faked (they would hit the vast/HF network).
  // The rate source is a fixed priced offer ($1.60/h × 1.2 = 192 cents).
  const actual = await importOriginal<typeof import("@/lib/gpu/provision")>();
  return {
    ...actual,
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
    createInstance: (...args: unknown[]) => fakeCreate(...(args as [])) as Promise<number>,
    destroyInstance: (...args: unknown[]) => fakeDestroy(...(args as [])) as Promise<void>,
  };
});

/**
 * Scoped store mock (vi.doMock — NOT file-scope vi.mock): a file-scope mock
 * factory is evaluated once per file, so real functions spread through it
 * would pin every later test to the first test's sqlite file. doMock applies
 * to the next import inside the same reset snapshot, which is what those
 * release-failure tests want. Cleanup in afterEach (doUnmock).
 */
async function freshWithFailingRelease() {
  vi.doMock("@/lib/gpu/store", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/lib/gpu/store")>();
    return {
      ...actual,
      releaseStartLease: async () => {
        throw new Error("D1 outage");
      },
    };
  });
  return fresh();
}

async function fresh() {
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  process.env.APP_DB_PATH = TMP;
  process.env.VAST_API_KEY = "k";
  const db = await import("@/lib/db");
  const users = await import("@/lib/users");
  const purchases = await import("@/lib/purchases");
  const store = await import("@/lib/gpu/store");
  const lifecycle = await import("@/lib/gpu/lifecycle");
  const autorent = await import("@/lib/gpu/autorent");
  return { getDb: db.getDb, users, purchases, ...store, ...lifecycle, maybeAutoRent: autorent.maybeAutoRent };
}

afterEach(() => {
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  delete process.env.APP_DB_PATH;
  delete process.env.VAST_API_KEY;
  fakeCreate.mockReset();
  fakeDestroy.mockReset();
  vi.doUnmock("@/lib/gpu/store");
});

describe("gpu start lease (per-user instance-creation reservation)", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("two distinct purchases confirming concurrently issue exactly one Vast create, no orphan", async () => {
    const m = await fresh();
    // Hold the winner's create in flight until this test releases it: the
    // loser's lease attempt must land while the slot is held.
    let releaseCreate!: (id: number) => void;
    const held = new Promise<number>((resolve) => {
      releaseCreate = resolve;
    });
    fakeCreate.mockReturnValue(held);

    // Models seeded (no hf_repo → no HF weight fetch) so the served model can
    // be asserted per winning purchase.
    const db = await m.getDb();
    await db.run(
      "INSERT INTO offered_models (id, name, hf_repo, cluster_ids, created_at) VALUES (?,?,?,?,?)",
      "modelA", "Model A", null, JSON.stringify(["rtx4090x4"]), Date.now(),
    );
    await db.run(
      "INSERT INTO offered_models (id, name, hf_repo, cluster_ids, created_at) VALUES (?,?,?,?,?)",
      "modelB", "Model B", null, JSON.stringify(["rtx3090x4"]), Date.now(),
    );

    const uid = await m.users.createUser("r@example.com", "password123");
    const pa = await m.purchases.createPurchase(uid, 6, "btc", "na", "rtx4090x4", "modelA", true);
    const pb = await m.purchases.createPurchase(uid, 6, "btc", "nb", "rtx3090x4", "modelB", true);

    // The production confirm→fire branch, both purchases racing at once.
    // Launch both; the winner blocks inside createInstance until released.
    const work = Promise.all([
      (async () => {
        const r = await m.purchases.confirmPurchase(pa.id, "uuid-a", 190800);
        if (r?.credited) return m.maybeAutoRent(pa);
      })(),
      (async () => {
        const r = await m.purchases.confirmPurchase(pb.id, "uuid-b", 190800);
        if (r?.credited) return m.maybeAutoRent(pb);
      })(),
    ]);
    // one holder is stuck inside create; wait for it to get there
    await vi.waitFor(() => expect(fakeCreate).toHaveBeenCalledTimes(1));

    releaseCreate(101);
    await vi.waitFor(async () => (await m.getPodRow(uid))?.state === "starting");
    await work;

    // Exactly one Vast create (the lease winner), never a destroy.
    expect(fakeCreate).toHaveBeenCalledTimes(1);
    expect(fakeDestroy).not.toHaveBeenCalled();
    const row = (await m.getPodRow(uid))!;
    const winnerCluster = fakeCreate.mock.calls[0][0] as string;
    expect(row.cluster_id).toBe(winnerCluster);
    expect(row.instance_id).toBe(101);
    expect(row.model_id).toBe(
      ({ "rtx4090x4": "modelA", "rtx3090x4": "modelB" } as Record<string, string>)[winnerCluster],
    );

    // The loser's pack is banked for a manual start (both were credited at
    // confirmation; the loser simply did not rent).
    expect(await m.gpuBalance(uid, winnerCluster)).toBe(21600);
    const loserCluster = winnerCluster === "rtx4090x4" ? "rtx3090x4" : "rtx4090x4";
    expect(await m.gpuBalance(uid, loserCluster)).toBe(21600);
    // the lease is out (released on the winner's return)
    expect(await (await m.getDb()).get("SELECT * FROM gpu_start_leases")).toBeUndefined();
  });

  it("blocks a start while another one holds the lease, and frees it after a failure", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("a@example.com", "password123");
    await m.creditGpu(uid, "rtx4090x4", 21_600, "test");

    let releaseCreate!: (id: number) => void;
    fakeCreate.mockReturnValue(new Promise<number>((resolve) => {
      releaseCreate = resolve;
    }));
    const first = m.startGpuPod(uid, "rtx4090x4");
    await vi.waitFor(() => expect(fakeCreate).toHaveBeenCalledTimes(1));
    await expect(m.startGpuPod(uid, "rtx4090x4")).rejects.toThrow(/start is in progress/);
    expect(fakeCreate).toHaveBeenCalledTimes(1);

    // a crash after this create must still not wedge the slot forever:
    // resolve, let the holder finish, and the lease is gone.
    releaseCreate(303);
    const status = await first;
    expect(status.instanceId).toBe(303);
    await vi.waitFor(async () =>
      expect(await (await m.getDb()).get("SELECT * FROM gpu_start_leases")).toBeUndefined(),
    );
  });

  it("frees the lease when createInstance fails, so the next start works", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("b@example.com", "password123");
    await m.creditGpu(uid, "rtx4090x4", 21_600, "test");

    fakeCreate.mockRejectedValue(new Error("no rentable offers"));
    await expect(m.startGpuPod(uid, "rtx4090x4")).rejects.toThrow("could not rent an instance");
    expect(fakeCreate).toHaveBeenCalledTimes(1);
    // failed create leaves nothing tracked
    expect((await m.getPodRow(uid))?.state).toBeUndefined();

    fakeCreate.mockResolvedValue(404);
    const status = await m.startGpuPod(uid, "rtx4090x4");
    expect(status.instanceId).toBe(404);
    // A start response carries the real balance, not a placeholder: the UI can
    // decide "buy more" from it without waiting for a poll.
    expect(status.balanceSeconds).toBeGreaterThan(0);
  });

  it("a stale (expired) lease does not wedge starts; a live one does", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("c@example.com", "password123");
    await m.creditGpu(uid, "rtx4090x4", 21_600, "test");

    const db = await m.getDb();
    // live lease → blocked
    await db.run(
      "INSERT INTO gpu_start_leases (user_id, lease_id, expires_at) VALUES (?,?,?)",
      uid, "lease_live", Date.now() + 60_000,
    );
    await expect(m.startGpuPod(uid, "rtx4090x4")).rejects.toThrow(/start is in progress/);
    expect(fakeCreate).not.toHaveBeenCalled();

    // expired lease → taken over (replaced, new token issued)
    await db.run(
      "UPDATE gpu_start_leases SET expires_at = ? WHERE user_id = ?",
      Date.now() - 1, uid,
    );
    fakeCreate.mockResolvedValue(505);
    const status = await m.startGpuPod(uid, "rtx4090x4");
    expect(status.instanceId).toBe(505);
    expect(fakeDestroy).not.toHaveBeenCalled();
  });

  it("an already-starting same-cluster pod early-returns without contending", async () => {
    const m = await fresh();
    const uid = await m.users.createUser("d@example.com", "password123");
    await m.putPodRow(uid, {
      cluster_id: "rtx4090x4",
      instance_id: 77,
      state: "starting",
      endpoint: "1.1.1.1:80",
      api_key: "k",
      model_id: null,
      billed_upto: Date.now(),
      last_activity_at: Date.now(),
    });
    const status = await m.startGpuPod(uid, "rtx4090x4");
    expect(status.instanceId).toBe(77);
    expect(fakeCreate).not.toHaveBeenCalled();
    expect(fakeDestroy).not.toHaveBeenCalled();
    expect(await (await m.getDb()).get("SELECT * FROM gpu_start_leases")).toBeUndefined();
  });

  it("the TTL margin covers the abort-bounded worst-case create chain", async () => {
    // Every provider call in the hold window has its own fetch cap (vast
    // offer search ≤30s cached, create PUT ≤30s, HF weights ≤20s, plus a
    // ≤30s destroy across a cluster switch) — ≤110s stacked worst case.
    // The lease must comfortably outlive that so a create in flight is
    // never taken over (the duplicate-rental regression this slice closes).
    const { GPU_START_LEASE_TTL_MS } = await import("@/lib/gpu/store");
    // 176_000 = 1.6× the 110s stacked worst case (constant is 180s)
    expect(GPU_START_LEASE_TTL_MS).toBeGreaterThanOrEqual(176_000);
  });

  it("a failing lease release preserves the successful start and its lease is left to self-expire", async () => {
    vi.resetModules();
    const m = await freshWithFailingRelease();
    const uid = await m.users.createUser("e@example.com", "password123");
    await m.creditGpu(uid, "rtx4090x4", 21_600, "test");
    fakeCreate.mockResolvedValue(606);
    // the release failure must NOT surface as the start's own outcome
    const status = await m.startGpuPod(uid, "rtx4090x4");
    expect(status.instanceId).toBe(606);
    expect(fakeCreate).toHaveBeenCalledTimes(1);
    // the lease could not be released: it stays until TTL expiry
    expect(await (await m.getDb()).get("SELECT * FROM gpu_start_leases")).toBeDefined();
  });

  it("a failing lease release must not mask the create error", async () => {
    vi.resetModules();
    const m = await freshWithFailingRelease();
    const uid = await m.users.createUser("f@example.com", "password123");
    await m.creditGpu(uid, "rtx4090x4", 21_600, "test");
    fakeCreate.mockRejectedValue(new Error("no rentable offers"));
    await expect(m.startGpuPod(uid, "rtx4090x4")).rejects.toThrow(
      "could not rent an instance right now: no rentable offers",
    );
  });
});