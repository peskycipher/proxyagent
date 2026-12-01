import { z } from "zod";
import { requireUser, unauthorized } from "@/lib/route-session";
import { balanceSeconds } from "@/lib/credits";
import { ensureModelUp, modelChat } from "@/lib/inference";
import {
  openBilledRequest,
  persistAssistantMessage,
  pumpOpenAiSse,
} from "@/lib/chat/billed-stream";
import { getDb, newId } from "@/lib/db";
import { historyBudgets, trimHistory } from "@/lib/chat/chat-history";
import type { StreamPhase } from "@/lib/chat/stream-phase";
import { logger } from "@/lib/logger";
import { track } from "@/lib/telemetry";

const bodySchema = z.object({
  chatId: z.string().min(1).optional(),
  message: z.string().min(1).max(16000),
});

export async function POST(req: Request) {
  const user = await requireUser();
  if (!user) return unauthorized();
  const userId = user.id;

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    track("chat.rejected", { "app.chat.reason": "invalid_request" });
    return Response.json({ error: "invalid request" }, { status: 400 });
  }
  const { chatId, message } = parsed.data;

  const db = await getDb();
  const chatRow = chatId
    ? await db.get<{ id: string }>(
        "SELECT id FROM chats WHERE id = ? AND user_id = ?",
        chatId,
        userId,
      )
    : undefined;
  const effectiveChatId = chatRow?.id ?? newId("chat");

  // Target, lock, credit gate, and stream lifecycle are the billed-request
  // module's job. The gate runs BEFORE anything is written: a refused send must
  // not leave a chat row, a user message, or a request-count behind, and the
  // next request must not see a question the model never answered.
  const request = await openBilledRequest({
    source: "chat",
    userId,
    chatId: effectiveChatId,
    debitRef: (id) => `chat:${id}`,
  });
  if (request instanceof Response) return request;
  const { stream: bs, cleanup: streamCleanup } = request;

  if (!chatRow) {
    await db.run(
      "INSERT INTO chats (id, user_id, title, created_at) VALUES (?,?,?,?)",
      effectiveChatId,
      userId,
      message.slice(0, 60),
      Date.now(),
    );
  }
  const userMsgId = newId("msg");
  await db.run(
    "INSERT INTO messages (id, chat_id, role, content, created_at) VALUES (?,?,?,?,?)",
    userMsgId,
    effectiveChatId,
    "user",
    message,
    Date.now(),
  );

  track("chat.request", {
    "app.user.id": userId,
    "app.chat.id": effectiveChatId,
    "app.chat.is_new": !chatRow,
    "app.chat.message_chars": message.length,
  });

  const allHistory = await db.all<{ role: string; content: string }>(
    "SELECT role, content FROM messages WHERE chat_id = ? ORDER BY created_at ASC",
    effectiveChatId,
  );
  // Bound the prompt: newest messages win (see lib/chat/chat-history.ts) so long
  // chats cannot overflow the model context or bloat every request.
  const history = trimHistory(
    allHistory,
    historyBudgets().maxMessages,
    historyBudgets().maxChars,
  );

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      // The client can vanish at any moment (navigation, new chat, closed tab);
      // after that the controller is closed and every enqueue throws. Frames
      // are best-effort — billing and teardown must still run, exactly once.
      const send = (event: string, data: unknown) => {
        try {
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
          );
        } catch {
          /* client already gone */
        }
      };
      const startedAt = Date.now();
      let assistantContent = "";
      let phase: StreamPhase | null = null;
      // One event per transition: repeated warmup polls must not flood the
      // client, and moving off a phase clears its note.
      const setPhase = (next: StreamPhase) => {
        if (next === phase) return;
        phase = next;
        send("phase", { phase: next });
      };

      const cleanup = async () => {
        await streamCleanup(async (billed) => {
          await persistAssistantMessage(
            db,
            effectiveChatId,
            assistantContent,
            billed,
          );
          send("done", {
            billedSeconds: billed,
            chatId: effectiveChatId,
            balanceSeconds: await balanceSeconds(userId),
          });
          track("chat.completed", {
            "app.user.id": userId,
            "app.chat.id": effectiveChatId,
            "app.chat.billed_seconds": billed,
            "app.chat.response_chars": assistantContent.length,
            "app.chat.duration_ms": Date.now() - startedAt,
          });
        });
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      try {
        // 1) Model warmup: nothing is billed until startMetering(), so the
        //    page may say so while the poll runs. The poll reports one line per
        //    attempt and every attempt is the same phase, so the first report
        //    emits it and the rest dedupe.
        await ensureModelUp(() => setPhase("warmup"), bs.aborter.signal);

        // 2) Stream from Modal (OpenAI-compatible /v1/chat/completions).
        const upstreamRes = await modelChat(history, bs.aborter.signal);
        if (!upstreamRes.ok || !upstreamRes.body) {
          logger.error("model upstream error", {
            chatId: effectiveChatId,
            status: upstreamRes.status,
          });
          track("chat.failed", {
            "app.chat.id": effectiveChatId,
            "app.chat.upstream_status": upstreamRes.status,
          });
          send("error", {
            message: `model upstream error ${upstreamRes.status}`,
          });
          return;
        }

        send("chat_meta", { chatId: effectiveChatId });

        // Billing starts here — warmup time is free for the user; the
        // page-open meter freezes (the stream meter owns these seconds).
        // Every second from here is billed, including the wait before the
        // first delta arrives, so the wait must stop calling itself free.
        bs.startMetering();
        setPhase("thinking");

        assistantContent = await pumpOpenAiSse(upstreamRes.body, {
          signal: bs.aborter.signal,
          onDelta: (delta) => {
            // reasoning_content is ignored on purpose: the phase is already
            // `thinking` from the moment the meter started, so a reasoning
            // burst changes nothing, and reasoning is never persisted.
            if (!delta.content) return;
            // `answering` has no note: the answer is the activity now, so
            // entering it clears whatever the wait said.
            setPhase("answering");
            send("token", { text: delta.content });
          },
          onError: (e) => {
            send("error", { message: e.message });
            logger.error("chat stream failed", {
              chatId: effectiveChatId,
              error: e.message,
            });
          },
        });
      } catch (e) {
        send("error", { message: (e as Error).message });
        logger.error("chat stream failed", {
          chatId: effectiveChatId,
          error: (e as Error).message,
        });
      } finally {
        // Every exit — done, upstream error, read failure, client disconnect —
        // bills, persists, and releases the lock exactly once.
        await cleanup();
      }
    },
    cancel() {
      // client disconnected: abort upstream so the read loop (and billing) ends.
      bs.aborter.abort();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    },
  });
}
