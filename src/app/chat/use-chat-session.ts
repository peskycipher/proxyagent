"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { ChatSummary, Message } from "@/components/chat/types";
import { jsonSafe } from "@/lib/error-body";
import {
  beginTurn,
  createSendGate,
  readChatStream,
  rollbackTurn,
  sendCancelled,
  type ChatStreamState,
} from "@/app/chat/sse-events";

const EMPTY_STREAM: ChatStreamState = { messages: [], phase: null };

/** Decode a response body into the text chunks the stream protocol parses. */
async function* decodedChunks(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/**
 * Chat session state: the chat list, open thread, compose input, streaming
 * flag, and the stream phase the page renders a note for; history/open/
 * delete/send and the /api/chat SSE read loop. Owns the page's 401-on-send
 * login redirect.
 *
 * A send owns an identity (`createSendGate`). Opening another chat, starting a
 * new one, deleting the open one, or unmounting cancels it: its fetch aborts,
 * its later frames are dropped by the gate, and its abort is reported as a
 * cancellation rather than a connection failure. Dispatch and the read loop
 * sit beside the frame parser, so the protocol is one seam tested without
 * React.
 *
 * Cross-cutting signals stay with the composition point: `setError` writes
 * the message-area error, `onBalance` feeds the sidebar/countdown balance
 * (set from the `done` event), and `closeSidebar` runs on chat navigation.
 */
export function useChatSession({
  setError,
  onBalance,
  closeSidebar,
}: {
  setError: (message: string) => void;
  onBalance: (seconds: number | null) => void;
  closeSidebar: () => void;
}) {
  const router = useRouter();
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [chatId, setChatId] = useState<string | null>(null);
  const [stream, setStreamState] = useState<ChatStreamState>(EMPTY_STREAM);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  /** Same value as `stream`, readable synchronously by the read loop: dispatch
   *  appends to the transcript as it is now, not as the last render saw it. */
  const streamRef = useRef<ChatStreamState>(EMPTY_STREAM);
  /** Stable for the hook's life; every transcript writer takes an identity. */
  const [gate] = useState(createSendGate);

  /** Write the transcript and keep the ref the read loop reads in step. */
  const setStream = useCallback((next: ChatStreamState) => {
    streamRef.current = next;
    setStreamState(next);
  }, []);

  const refreshChats = useCallback(async () => {
    const res = await fetch("/api/chats");
    if (res.ok) {
      const body = (await res.json()) as { chats: ChatSummary[] };
      setChats(body.chats);
    }
  }, []);

  useEffect(() => {
    refreshChats();
  }, [refreshChats]);

  /** Drop the wait note without disturbing the transcript. */
  const clearPhaseNote = useCallback(() => {
    if (streamRef.current.phase !== null) {
      setStream({ ...streamRef.current, phase: null });
    }
  }, [setStream]);

  /** Cancel the transcript's current writer: its fetch aborts and its later
   *  frames are dropped by the gate rather than dispatched. */
  const cancelStream = useCallback(() => {
    gate.cancel();
    setStreaming(false);
    clearPhaseNote();
  }, [gate, clearPhaseNote]);

  // Leaving the page ends the stream too; its frames must not arrive at a
  // component that is gone.
  useEffect(() => () => gate.cancel(), [gate]);

  async function openChat(id: string) {
    // The load is itself an identity: a slow response cannot overwrite a
    // thread the user has since opened, started, or sent in.
    cancelStream();
    const navigation = gate.begin();
    setChatId(id);
    closeSidebar();
    try {
      const res = await fetch(`/api/chats/${id}`, { signal: navigation.signal });
      if (!gate.isCurrent(navigation.id) || !res.ok) return;
      const body = (await res.json()) as { messages: Message[] };
      if (!gate.isCurrent(navigation.id)) return;
      setStream({ messages: body.messages, phase: null });
    } catch {
      // A superseded navigation is not a failure; the current one owns state.
    }
  }

  function newChat() {
    cancelStream();
    setChatId(null);
    setStream(EMPTY_STREAM);
    setError("");
    closeSidebar();
  }

  async function deleteChat(id: string) {
    // Avoid racing an in-flight stream that still writes messages to this chat.
    // No confirmation: clicking the trash icon deletes the thread immediately.
    // (The button itself is disabled while a stream is in flight, so no other
    // guard is needed here.)
    if (streaming) return;
    const res = await fetch(`/api/chats/${id}`, { method: "DELETE" });
    if (res.ok) {
      setChats((c) => c.filter((x) => x.id !== id));
      if (chatId === id) {
        cancelStream();
        setChatId(null);
        setStream(EMPTY_STREAM);
      }
    } else {
      setError("failed to delete chat");
    }
  }

  async function send(e: React.SubmitEvent) {
    e.preventDefault();
    const text = input.trim();
    if (!text || streaming) return;
    setInput("");
    setError("");

    const current = gate.begin();
    setStream(beginTurn(streamRef.current, text));
    setStreaming(true);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chatId: chatId ?? undefined, message: text }),
        signal: current.signal,
      });
      if (!gate.isCurrent(current.id)) return;
      if (!res.ok || !res.body) {
        const body = await jsonSafe<{ error?: string }>(res);
        if (!gate.isCurrent(current.id)) return;
        // The turn's placeholder was ours to remove; the user's message stays.
        setStream(rollbackTurn(streamRef.current));
        if (res.status === 401) {
          // Sliding session expired while the tab sat idle — back to login.
          router.push("/login");
        } else {
          setError(body.error ?? `request failed (${res.status})`);
        }
        return;
      }

      await readChatStream({
        send: current,
        gate,
        chunks: decodedChunks(res.body),
        initial: streamRef.current,
        sink: {
          onChunk(state, signals) {
            setStream(state);
            for (const signal of signals) {
              if (signal.type === "chat_meta") {
                setChatId(signal.chatId);
              } else if (signal.type === "done") {
                if (signal.balanceSeconds !== null) onBalance(signal.balanceSeconds);
                refreshChats();
              } else {
                setError(signal.message);
              }
            }
          },
        },
      });
    } catch {
      // A cancelled send is not a failure: the user left the stream on purpose.
      if (!sendCancelled(gate, current.id)) setError("connection lost");
    } finally {
      // A superseded send leaves the flag alone; the send that replaced it owns
      // it now. Only the live send clears its own phase note and flag.
      if (gate.isCurrent(current.id)) {
        setStreaming(false);
        clearPhaseNote();
        gate.cancel();
      }
    }
  }

  return {
    chats, chatId, messages: stream.messages, input, setInput, streaming, phase: stream.phase,
    refreshChats, openChat, newChat, deleteChat, send,
  };
}
