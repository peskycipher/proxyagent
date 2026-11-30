import { describe, it, expect } from "vitest";
import { decideStart, decideAlarmAction } from "@/lib/pod/logic";

describe("decideStart (v2 snapshot → transition decision)", () => {
  it("RUNNING needs no start call — avoids the duplicate-start 409 race", () => {
    expect(decideStart({ status: "RUNNING", actions: ["stop"] })).toBe("noop-running");
  });

  it("STARTING/PROVISIONING waits instead of re-issuing start", () => {
    // A concurrent request already triggered the start; a second POST /action
    // would 409 and (pre-redesign) fail the chat.
    expect(decideStart({ status: "STARTING", actions: [] })).toBe("wait");
    expect(decideStart({ status: "PROVISIONING", actions: ["start"] })).toBe("wait");
  });

  it("stopped pods start only when the provider advertises the action", () => {
    expect(decideStart({ status: "EXITED", actions: ["start", "delete"] })).toBe("start");
  });

  it("no start action available → wait, not a doomed start call", () => {
    expect(decideStart({ status: "EXITED", actions: [] })).toBe("wait");
  });

  it("ERROR and TERMINATED are terminal", () => {
    expect(decideStart({ status: "ERROR", actions: ["start"] })).toBe("error");
    expect(decideStart({ status: "TERMINATED", actions: [] })).toBe("error");
  });
});

describe("decideAlarmAction (idle stop vs re-arm)", () => {
  const now = 1_000_000;

  it("a live stream lease prevents the stop even past the idle window", () => {
    // A stream that stopped emitting chunks but is still connected (long
    // prompt eval) must not lose its pod mid-request.
    const decision = decideAlarmAction({
      now,
      lastActivityAt: now - 10 * 60_000, // long past the idle window
      liveLeaseCount: 1,
      idleTimeoutMs: 600_000,
    });
    expect(decision).toEqual({ action: "rearm", alarmAt: now + 30_000 });
  });

  it("idle window not yet elapsed → re-arm at exactly lastActivity+timeout", () => {
    const lastActivityAt = now - 100_000;
    const decision = decideAlarmAction({
      now,
      lastActivityAt,
      liveLeaseCount: 0,
      idleTimeoutMs: 600_000,
    });
    expect(decision).toEqual({ action: "rearm", alarmAt: lastActivityAt + 600_000 });
  });

  it("idle past the window with no leases → stop", () => {
    const decision = decideAlarmAction({
      now,
      lastActivityAt: now - 700_000,
      liveLeaseCount: 0,
      idleTimeoutMs: 600_000,
    });
    expect(decision).toEqual({ action: "stop" });
  });
});
