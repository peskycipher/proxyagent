import { describe, it, expect } from "vitest";
import { GET } from "@/app/api/health/route";

describe("readiness probe", () => {
  it("answers ok when the declared tables exist", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});
