import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";

const { authMock } = vi.hoisted(() => ({ authMock: vi.fn() }));
vi.mock("@/auth", () => ({ auth: authMock }));

const TMP = path.join(process.cwd(), "data", "test-chat-presence.db");

interface BalanceBody {
  balanceSeconds: number;
}

/** The route's JSON body, checked before it is trusted. */
function body(b: unknown): BalanceBody {
  if (typeof b === "object" && b !== null && "balanceSeconds" in b) {
    const value = b.balanceSeconds;
    if (typeof value === "number") return { balanceSeconds: value };
  }
  throw new Error("response did not carry a numeric balanceSeconds");
}

async function fresh() {
  vi.resetModules();
  fs.mkdirSync(path.dirname(TMP), { recursive: true });
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  process.env.APP_DB_PATH = TMP;
  const dbMod = await import("@/lib/db");
  const creditsMod = await import("@/lib/credits");
  const usersMod = await import("@/lib/users");
  return { db: await dbMod.getDb(), ...creditsMod, ...usersMod };
}

afterEach(() => {
  if (fs.existsSync(TMP)) fs.rmSync(TMP);
  delete process.env.APP_DB_PATH;
  authMock.mockReset();
  vi.resetModules();
});

describe("chat presence is a balance read, not a clock", () => {
  beforeEach(() => {
    authMock.mockReset();
    vi.resetModules();
  });

  it("answers 401 for an anonymous caller", async () => {
    await fresh();
    authMock.mockResolvedValueOnce(null);
    const { POST } = await import("@/app/api/chat-presence/route");
    expect((await POST()).status).toBe(401);
  });

  it("returns the balance and bills nothing, however many beats pass", async () => {
    const m = await fresh();
    const uid = await m.createUser("pr1@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    authMock.mockResolvedValue({ user: { id: uid } });

    const { POST } = await import("@/app/api/chat-presence/route");
    expect(body(await (await POST()).json()).balanceSeconds).toBe(100);
    expect(body(await (await POST()).json()).balanceSeconds).toBe(100);
    // Beats later, still nothing billed: an open page is free (ADR-0001).
    expect(await m.balanceSeconds(uid)).toBe(100);
    const txns = await m.txnsFor(uid);
    expect(txns.filter((t) => t.reason === "chat-open")).toHaveLength(0);
  });

  it("reports a spent balance as zero without a 402", async () => {
    const m = await fresh();
    const uid = await m.createUser("pr2@example.com", "password123");
    await m.credit(uid, 1, "purchase:t");
    await m.debit(uid, 1, "chat:test");
    authMock.mockResolvedValue({ user: { id: uid } });

    const { POST } = await import("@/app/api/chat-presence/route");
    const res = await POST();
    expect(res.status).toBe(200);
    expect(body(await res.json()).balanceSeconds).toBe(0);
  });

  it("never writes the retired page-open clock", async () => {
    const m = await fresh();
    const uid = await m.createUser("pr3@example.com", "password123");
    await m.credit(uid, 100, "purchase:t");
    authMock.mockResolvedValue({ user: { id: uid } });

    const { POST } = await import("@/app/api/chat-presence/route");
    await POST();
    const row = await m.db.get<{ open_billed_at: number | null }>(
      "SELECT open_billed_at FROM users WHERE id = ?",
      uid,
    );
    expect(row?.open_billed_at ?? null).toBeNull();
  });
});
