import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  forgetConfirmations,
  parseExplorer,
  readConfirmations,
} from "@/lib/confirmation-count";

const TXID = "0c3bc7336b19a3c5249afb78bf06f3f1e3f4f8f65dff4429b79350ded675c2bb";

/** The shape xmrchain actually returned when measured. */
const payload = (confirmations: unknown, height: unknown = 3820573) => ({
  data: {
    confirmations,
    current_height: height,
    block_height: 3820559,
    coinbase: false,
  },
  status: "success",
});

beforeEach(() => forgetConfirmations(TXID));
afterEach(() => {
  vi.unstubAllGlobals();
  forgetConfirmations(TXID);
});

describe("explorer payload at the boundary", () => {
  it("reads the measured shape", () => {
    expect(parseExplorer(payload(15))).toEqual({ confirmations: 15, chainHeight: 3820573 });
  });

  it("accepts a reported zero, which is a real answer", () => {
    expect(parseExplorer(payload(0))?.confirmations).toBe(0);
  });

  it("rejects anything that is not the documented shape", () => {
    // A third party's schema is not ours to trust: a missing count must read as
    // unknown, never as zero.
    for (const bad of [null, {}, { data: null }, { data: { confirmations: "x" } }]) {
      expect(parseExplorer(bad), JSON.stringify(bad)).toBeNull();
    }
    // Negative and fractional counts are not counts.
    expect(parseExplorer(payload(-1))).toBeNull();
    expect(parseExplorer(payload(1.5))).toBeNull();
  });
});

describe("reading the count", () => {
  it("fetches from the one fixed host, by transaction id", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
      new Response(JSON.stringify({ ...payload(15), echo: [url, !!init] }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    expect(await readConfirmations(TXID, 1_000)).toEqual({ confirmations: 15, chainHeight: 3820573 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`https://xmrchain.net/api/transaction/${TXID}`);
  });

  it("never fetches anything that is not a 64-hex transaction id", async () => {
    // The txid comes from our own stored invoice, but this is the guard that
    // keeps a crafted value from turning the reader into an open proxy.
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    for (const bad of ["", "nothex", "https://evil.example/x", "abc/../def", TXID + "0"]) {
      expect(await readConfirmations(bad, 1_000), bad).toBeNull();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("caches for one block time, so a fast poll costs one call", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls++;
      return new Response(JSON.stringify(payload(15)), { status: 200 });
    }));

    await readConfirmations(TXID, 1_000);
    await readConfirmations(TXID, 60_000); // 59 s later: cached
    expect(calls).toBe(1);

    // Past the two-minute block window the count can have moved, so read again.
    await readConfirmations(TXID, 121_000);
    expect(calls).toBe(2);
  });

  it("reports unknown, not zero, when the explorer fails", async () => {
    for (const failing of [
      async () => { throw new Error("network down"); },
      async () => new Response("nope", { status: 500 }),
      async () => new Response("<html>not json</html>", { status: 200 }),
      async () => new Response(JSON.stringify({ data: {} }), { status: 200 }),
    ]) {
      vi.stubGlobal("fetch", vi.fn(failing as never));
      expect(await readConfirmations(TXID, 1_000)).toBeNull();
    }
  });

  it("does not cache a failure, so the next poll can recover", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls++;
      return calls === 1
        ? new Response("nope", { status: 503 })
        : new Response(JSON.stringify(payload(3)), { status: 200 });
    }));
    expect(await readConfirmations(TXID, 1_000)).toBeNull();
    expect(await readConfirmations(TXID, 2_000)).toEqual({ confirmations: 3, chainHeight: 3820573 });
  });

  it("refuses to follow a redirect away from the fixed host", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
      new Response(JSON.stringify({ url, redirected: !!init }), {
        status: 302,
        headers: { location: "https://evil.example" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await readConfirmations(TXID, 1_000);
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit)?.redirect).toBe("error");
  });
});
