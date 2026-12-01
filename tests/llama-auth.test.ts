import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// The backend bearer credential has one owner: llamaAuthHeaders in
// lib/inference. The chat model call and the llama-ui passthrough must both
// send exactly what it builds, and neither may send an auth header when
// LLAMA_API_KEY is unset.
//
// Both modules read LLAMA_API_KEY when the call runs, not at import time, so
// one static import serves every case; each test only moves the env var.

const { requireUserMock } = vi.hoisted(() => ({ requireUserMock: vi.fn() }));
vi.mock("@/lib/route-session", () => ({
  requireUser: requireUserMock,
  unauthorized: () => new Response("unauthorized", { status: 401 }),
}));
vi.mock("@/lib/telemetry", () => ({ track: vi.fn() }));

import { llamaAuthHeaders, modelChat } from "@/lib/inference";
import { GET, POST } from "@/app/llama-ui/[...llamaPath]/route";

interface FetchCallInit {
  headers?: Record<string, string>;
}

/** Headers the last upstream fetch was called with. */
function sentHeaders(fetchMock: { mock: { calls: unknown[][] } }): Record<string, string> {
  const calls = fetchMock.mock.calls;
  const init = calls[calls.length - 1]?.[1] as FetchCallInit | undefined;
  return init?.headers ?? {};
}

function sseResponse(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'),
      );
      controller.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function stubFetch(
  response: () => Response,
): { mock: { calls: unknown[][] } } & ((input: unknown, init?: RequestInit) => Promise<Response>) {
  const fetchMock = vi.fn(async () => response());
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const ctx = (llamaPath: string[]) => ({ params: Promise.resolve({ llamaPath }) });

describe("backend bearer credential", () => {
  beforeEach(() => {
    process.env.LLAMA_SERVER_URL = "https://llama.test";
    requireUserMock.mockResolvedValue({ id: "user-1" });
  });
  afterEach(() => {
    delete process.env.LLAMA_SERVER_URL;
    delete process.env.LLAMA_API_KEY;
    vi.unstubAllGlobals();
  });

  it("builds the header from LLAMA_API_KEY, and nothing when it is unset", () => {
    process.env.LLAMA_API_KEY = "backend-key"; // gitleaks:allow
    expect(llamaAuthHeaders()).toEqual({ authorization: "Bearer backend-key" });

    delete process.env.LLAMA_API_KEY;
    expect(llamaAuthHeaders()).toEqual({});
  });

  it("is what the chat model call sends", async () => {
    process.env.LLAMA_API_KEY = "backend-key"; // gitleaks:allow
    const fetchMock = stubFetch(sseResponse);

    await modelChat([{ role: "user", content: "hello" }], new AbortController().signal);

    expect(sentHeaders(fetchMock)).toMatchObject(llamaAuthHeaders());
    expect(sentHeaders(fetchMock).authorization).toBe("Bearer backend-key");
  });

  it("is what the llama-ui passthrough sends", async () => {
    process.env.LLAMA_API_KEY = "backend-key"; // gitleaks:allow
    const fetchMock = stubFetch(() => new Response("{}", { status: 200 }));

    await GET(new Request("https://app.test/llama-ui/props"), ctx(["props"]));
    expect(sentHeaders(fetchMock).authorization).toBe("Bearer backend-key");

    await POST(
      new Request("https://app.test/llama-ui/tokenize", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      ctx(["tokenize"]),
    );
    expect(sentHeaders(fetchMock).authorization).toBe("Bearer backend-key");
  });

  it("agrees between the chat model call and the passthrough", async () => {
    process.env.LLAMA_API_KEY = "shared-key"; // gitleaks:allow
    const fetchMock = stubFetch(() => new Response("{}", { status: 200 }));

    await modelChat([{ role: "user", content: "hello" }], new AbortController().signal);
    const modelAuth = sentHeaders(fetchMock).authorization;

    await GET(new Request("https://app.test/llama-ui/props"), ctx(["props"]));
    expect(sentHeaders(fetchMock).authorization).toBe(modelAuth);
  });

  it("sends no auth header through the passthrough when the key is unset", async () => {
    delete process.env.LLAMA_API_KEY;
    const fetchMock = stubFetch(() => new Response("{}", { status: 200 }));

    await GET(new Request("https://app.test/llama-ui/props"), ctx(["props"]));

    const headers = sentHeaders(fetchMock);
    expect(headers.authorization).toBeUndefined();
    expect(headers.Authorization).toBeUndefined();
  });
});
