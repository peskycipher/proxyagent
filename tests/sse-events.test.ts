import { describe, expect, it } from "vitest";
import { parseSseEvents } from "@/app/chat/sse-events";

describe("parseSseEvents", () => {
  it("parses complete frames and empties the buffer", () => {
    const { events, buffer } = parseSseEvents("", 'event: token\ndata: {"text":"hi"}\n\nevent: status\ndata: {"status":"ready"}\n\n');
    expect(events).toEqual([
      { name: "token", data: { text: "hi" } },
      { name: "status", data: { status: "ready" } },
    ]);
    expect(buffer).toBe("");
  });

  it("retains a partial frame for the next chunk", () => {
    const first = parseSseEvents("", 'event: token\ndata: {"te');
    expect(first.events).toEqual([]);
    expect(first.buffer).toBe('event: token\ndata: {"te');

    const second = parseSseEvents(first.buffer, 'xt":"a b"}\n\n');
    expect(second.events).toEqual([{ name: "token", data: { text: "a b" } }]);
    expect(second.buffer).toBe("");
  });

  it("keeps the split-point frame even when a chunk ends exactly at \\n\\n boundary", () => {
    const first = parseSseEvents("", "event: token\ndata: {}\n\n");
    expect(first.events.length).toBe(1);
    expect(first.buffer).toBe("");
  });

  it("parses all five protocol event names", () => {
    const chunk = [
      'event: token\ndata: {"text":"T"}',
      'event: status\ndata: {"status":"starting"}',
      'event: chat_meta\ndata: {"chatId":"c1"}',
      'event: done\ndata: {"balanceSeconds": 120}',
      'event: error\ndata: {"message":"boom"}',
    ].join("\n\n") + "\n\n";
    const { events } = parseSseEvents("", chunk);
    expect(events.map((e) => e.name)).toEqual(["token", "status", "chat_meta", "done", "error"]);
    expect(events[3].data).toEqual({ balanceSeconds: 120 });
    expect(events[4].data).toEqual({ message: "boom" });
  });

  it("skips frames missing an event or data line", () => {
    const { events } = parseSseEvents("", "token\n\n:not-data\n\n");
    expect(events).toEqual([]);
  });

  it("reassembles frames delivered one byte at a time", () => {
    const whole = 'event: token\ndata: {"text":"stream"}\n\nevent: done\ndata: {"balanceSeconds":5}\n\n';
    let buffer = "";
    const seen: string[] = [];
    for (const ch of whole) {
      const parsed = parseSseEvents(buffer, ch);
      buffer = parsed.buffer;
      for (const ev of parsed.events) seen.push(ev.name);
    }
    expect(seen).toEqual(["token", "done"]);
    expect(buffer).toBe("");
  });
});