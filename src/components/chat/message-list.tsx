import type { RefObject } from "react";
import type { Message } from "./types";
import { streamPhaseCopy, type StreamPhase } from "@/lib/chat/stream-phase";
import { Markdown } from "@/components/chat/markdown";

/** The scrolling transcript: empty state, bubbles, phase/error notes. */
export default function MessageList({
  messages,
  phase,
  error,
  streaming,
  bottomRef,
}: {
  messages: Message[];
  phase: StreamPhase | null;
  error: string;
  streaming: boolean;
  bottomRef: RefObject<HTMLDivElement | null>;
}) {
  // The note for the current phase, or nothing. `answering` and an unknown
  // phase both read as null: the transcript already shows the activity.
  const note = streamPhaseCopy(phase);
  return (
    <div className="chat-scroll">
      <div className="message-col">
        {messages.length === 0 && (
          <div className="muted msg-empty">New chat — messages are metered per second of model time.</div>
        )}
        {messages.map((m, i) => (
          <div key={i} className={`msg-row${m.role === "user" ? " user" : ""}`}>
            <div className={`msg-bubble${m.role === "user" ? " user" : ""}`}>
              {/* Assistant output is markdown. A user's own message is shown as
                  they typed it: reinterpreting their words as markup would
                  mangle a message that happens to contain an asterisk. */}
              {m.role === "assistant" ? <Markdown content={m.content} /> : m.content}
              {m.role === "assistant" && !m.content && streaming && <span className="muted">…</span>}
            </div>
          </div>
        ))}
        {note && <div className="muted msg-note">⏳ {note}</div>}
        {error && <div className="error msg-note">{error}</div>}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
