import type { BackendEvent } from "@/lib/vast-events";

/** Backend instance pill: vast.ai webhook-fed state of the llama.cpp backend. */
export default function BackendPill({ backend }: { backend: BackendEvent }) {
  const ui =
    backend.state === "live"
      ? { text: "Backend online", title: "The inference instance is running (vast.ai webhook feed)." }
      : backend.state === "idle"
        ? {
            text: "Backend idle — your next message starts it (warmup can take ~a minute)",
            title: "The vast.ai instance idles to zero when unused; sending a message boots it again.",
          }
        : {
            text: "Backend error — support has been notified",
            title: "The vast.ai instance reported an error or was deleted.",
          };
  return (
    <div className={`chat-backend-pill chat-backend-${backend.state}`} title={ui.title}>
      <span className="chat-backend-dot" aria-hidden="true" />
      <span>{ui.text}</span>
    </div>
  );
}