/** SSE frame parsing for /api/chat streams, extracted verbatim from
 *  ChatClient's send loop: frames split on "\n\n", `event: <name>` and
 *  `data: <json>` lines, incomplete frames retained in the buffer for the
 *  next chunk. Throws on malformed JSON — callers already guard with try/catch. */
export interface SseEvent {
  name: string;
  data: Record<string, unknown>;
}

/** Feed one decoded chunk; returns the complete events it ends and the
 *  partial frame to retain for the next chunk. */
export function parseSseEvents(buffer: string, text: string): { events: SseEvent[]; buffer: string } {
  buffer += text;
  const events: SseEvent[] = [];
  const frames = buffer.split("\n\n");
  buffer = frames.pop() ?? "";
  for (const frame of frames) {
    const lines = frame.split("\n");
    const name = lines.find((l) => l.startsWith("event: "))?.slice(7);
    const dataLine = lines.find((l) => l.startsWith("data: "))?.slice(6);
    if (!name || !dataLine) continue;
    events.push({ name, data: JSON.parse(dataLine) as Record<string, unknown> });
  }
  return { events, buffer };
}