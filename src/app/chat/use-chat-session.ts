"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type { ChatSummary, Message } from "@/components/chat/types";
import { jsonSafe } from "@/lib/error-body";
import { parseSseEvents } from "@/app/chat/sse-events";

/**
 * Chat session state: the chat list, open thread, compose input, streaming
 * flag, and status line; history/open/delete/send and the /api/chat SSE
 * read loop. Owns the page's 401-on-send login redirect.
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
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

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

  async function openChat(id: string) {
    setChatId(id);
    setStreaming(false);
    setStatus(null);
    closeSidebar();
    const res = await fetch(`/api/chats/${id}`);
    if (res.ok) {
      const body = (await res.json()) as { messages: Message[] };
      setMessages(body.messages);
    }
  }

  function newChat() {
    setChatId(null);
    setMessages([]);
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
        setChatId(null);
        setMessages([]);
        setStatus(null);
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
    setMessages((m) => [...m, { role: "user", content: text }, { role: "assistant", content: "" }]);
    setStreaming(true);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chatId: chatId ?? undefined, message: text }),
      });
      if (!res.ok || !res.body) {
        const body = await jsonSafe<{ error?: string }>(res);
        if (res.status === 401) {
          // Sliding session expired while the tab sat idle — back to login.
          setMessages((m) => m.filter((_, i) => i < m.length - 1));
          router.push("/login");
          return;
        }
        setError(body.error ?? `request failed (${res.status})`);
        setStreaming(false);
        setMessages((m) => m.filter((_, i) => i < m.length - 1));
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const parsed = parseSseEvents(buffer, decoder.decode(value, { stream: true }));
        buffer = parsed.buffer;
        for (const ev of parsed.events) {
          const data = ev.data;
          if (ev.name === "token") {
            setMessages((m) => {
              const copy = [...m];
              copy[copy.length - 1] = { role: "assistant", content: copy[copy.length - 1].content + String(data.text ?? "") };
              return copy;
            });
          } else if (ev.name === "status") {
            const s = String(data.status ?? "");
            setStatus(s === "ready" ? null : s.replace("_", " "));
          } else if (ev.name === "chat_meta") {
            setChatId(String(data.chatId));
          } else if (ev.name === "done") {
            if (typeof data.balanceSeconds === "number") onBalance(data.balanceSeconds);
            refreshChats();
          } else if (ev.name === "error") {
            setError(String(data.message ?? "stream error"));
          }
        }
      }
    } catch {
      setError("connection lost");
    } finally {
      setStreaming(false);
      setStatus(null);
    }
  }

  return {
    chats, chatId, messages, input, setInput, streaming, status,
    refreshChats, openChat, newChat, deleteChat, send,
  };
}