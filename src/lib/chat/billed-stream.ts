/**
 * Shared billing-stream lifecycle for /api/chat and the /llama-ui completion
 * proxy: per-account chat lock, balance gate, stop-loss abort capped at the
 * pre-stream balance, lock/lease heartbeat, and the once-guarded teardown —
 * meter, debit of real usage, unfreeze the page-open clock, route finalize,
 * release both locks. Route-specific parts (transcript persistence, SSE
 * events, stream parsing) stay in the routes, except the two shared helpers
 * this module exports (openAiSseDelta, persistAssistantMessage); the lifecycle
 * lives here so billing/lock semantics change in exactly one place.
 */
import { Meter } from "@/lib/meter";
import { pauseStream, resumeStream } from "@/lib/chat/chat-presence";
import {
  acquireChatLock,
  releaseChatLock,
  renewChatLock,
  type ChatLockLease,
  CHAT_LOCK_RENEW_INTERVAL_MS,
} from "@/lib/chat/chat-lock";
import {
  beginModelStream,
  endModelStream,
  renewModelStream,
} from "@/lib/inference";
import { balanceSeconds, debit } from "@/lib/credits";
import { logger } from "@/lib/logger";
import { track } from "@/lib/telemetry";
import { newId, type Db } from "@/lib/db";
import { dedicatedTarget, type DedicatedTarget } from "@/lib/gpu/lifecycle";
import { gpuControl } from "@/lib/gpu/control";

export type BilledSource = "chat" | "llamaproxy";

export interface OpenAiSseDelta {
  content?: string;
  reasoning_content?: string;
}

/**
 * Parse one OpenAI-compatible SSE `data:` line into its delta. Returns null
 * for non-`data:` lines, the `[DONE]` sentinel, and malformed JSON — callers
 * skip nulls. /api/chat reacts to reasoning_content; the /llama-ui passthrough
 * reads content only while forwarding bytes untouched.
 */
export function openAiSseDelta(line: string): OpenAiSseDelta | null {
  if (!line.startsWith("data: ")) return null;
  const payload = line.slice(6).trim();
  if (payload === "[DONE]") return null;
  try {
    return (
      (JSON.parse(payload) as { choices?: Array<{ delta?: OpenAiSseDelta }> })
        .choices?.[0]?.delta ?? null
    );
  } catch {
    return null;
  }
}

const REJECT_REASON_KEY: Record<BilledSource, string> = {
  chat: "app.chat.reason",
  llamaproxy: "app.reason",
};

/** The assistant transcript/audit row both billed routes persist on teardown. */
export async function persistAssistantMessage(
  db: Db,
  chatId: string,
  content: string,
  billedSeconds: number,
): Promise<void> {
  if (!content) return;
  await db.run(
    "INSERT INTO messages (id, chat_id, role, content, billed_seconds, created_at) VALUES (?,?,?,?,?,?)",
    newId("msg"), chatId, "assistant", content, billedSeconds, Date.now(),
  );
}

/**
 * Request prelude both billing routes share: one stream per account (TTL
 * lock), and at least one credited second. Returns the refusal response to
 * send, or the balance that pays for the stream when the caller may proceed
 * (lock held).
 *
 * The balance source is the rental target, resolved once by the caller and
 * handed in whole. It used to be an optional number, which meant omitting it
 * silently gated a dedicated user on their empty shared account while their
 * pack was fully paid; passing the target instead makes that unrepresentable.
 */
export async function billedStreamGate(
  source: BilledSource,
  userId: string,
  /** The user's running rental, or null when the shared model serves them. */
  target: DedicatedTarget | null,
): Promise<Response | { balance: number; lease: ChatLockLease }> {
  const lease = await acquireChatLock(userId);
  if (!lease) {
    track(`${source}.rejected`, {
      "app.user.id": userId,
      [REJECT_REASON_KEY[source]]: "already_streaming",
    });
    return Response.json(
      { error: "another request is already streaming for this account" },
      { status: 429 },
    );
  }
  const balance = target ? target.balanceSeconds : await balanceSeconds(userId);
  if (balance < 1) {
    track(`${source}.rejected`, {
      "app.user.id": userId,
      [REJECT_REASON_KEY[source]]: "insufficient_credits",
    });
    return Response.json(
      { error: "insufficient credits — buy more time in the portal" },
      { status: 402 },
    );
  }
  return { balance, lease };
}

export interface BilledStreamOpts {
  source: BilledSource;
  userId: string;
  chatId: string;
  /** Account balance when the model request began — caps stop-loss. */
  balance: number;
  /** Ledger reference, e.g. "chat:<id>" or "llamaproxy:<id>". */
  debitRef: string;
  /** The lock this stream holds. Renewal and release are token-scoped. */
  lease: ChatLockLease;
  /**
   * Dedicated-instance streams: uptime is billed by the UserPodController
   * clock, so teardown meters the stream (stop-loss, transcript audit) but
   * must not debit anything — otherwise the same seconds are paid twice.
   */
  noDebit?: boolean;
  /** Extra per-heartbeat side effect (dedicated idle-deadline touch). */
  onHeartbeat?: () => void;
}

/**
 * Owns the aborter, stop-loss timer, and lock heartbeat for one billed
 * stream; `cleanup()` runs the teardown exactly once (idempotent).
 *
 * Stop-loss: a stream may never bill more than the balance the account held
 * when the model request began. The abort ends the upstream read; cleanup
 * then bills actual usage — the user is charged only for real model time,
 * capped at their balance (never overdrawn, never overcharged). Only
 * balance-growing operations (purchase confirms) can change the balance
 * during a stream: billing streams are one-per-account via the chat lock.
 */
export class BilledStream {
  readonly aborter = new AbortController();
  /** null until billing starts — warmup time is free for the user. */
  private meter: Meter | null = null;
  private readonly stopLoss: ReturnType<typeof setTimeout>;
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private cleanedUp = false;

  constructor(private p: BilledStreamOpts) {
    this.stopLoss = setTimeout(
      () => this.aborter.abort(),
      Math.max(1, p.balance) * 1000,
    );
    // Keep both locks alive while the stream runs — the chat lock TTL and the
    // pod-controller stream lease (vast only) — renewing well inside both
    // TTLs so a minutes-long stream never expires mid-flight.
    this.heartbeat = setInterval(() => {
      renewChatLock(p.lease)
        .then((held) => {
          if (!held)
            logger.error(`${p.source} lock lost mid-stream`, {
              userId: p.userId,
            });
        })
        .catch((e) =>
          logger.error(`${p.source} lock renew failed`, {
            userId: p.userId,
            error: (e as Error).message,
          }),
        );
      renewModelStream(p.userId);
      p.onHeartbeat?.();
    }, CHAT_LOCK_RENEW_INTERVAL_MS);
  }

  /** Meter starts when the upstream stream opens; the page-open meter freezes. */
  startMetering(): void {
    if (this.meter) return;
    this.meter = new Meter();
    pauseStream(this.p.userId);
  }

  /**
   * Idempotent teardown: stop the meter, debit actual usage, unfreeze the
   * page clock, run `finalize` (transcript persistence / final SSE events),
   * then release both locks. The lock is released even when billing failed —
   * a stuck lock would block this user's next message until the TTL lapses.
   * `beginModelStream` must have been called upstream (lease covers warmup).
   */
  async cleanup(
    finalize?: (billed: number) => void | Promise<void>,
  ): Promise<void> {
    if (this.cleanedUp) return;
    this.cleanedUp = true;
    clearTimeout(this.stopLoss);
    let billed = 0;
    try {
      billed = this.meter?.stop() ?? 0;
      if (billed > 0 && !this.p.noDebit)
        await debit(this.p.userId, billed, this.p.debitRef);
      // Unfreeze the page-open clock at now() — stream time was billed by the
      // stream meter above, so no window is charged twice.
      await resumeStream(this.p.userId, Date.now());
      await finalize?.(billed);
    } catch (e) {
      // debit failure: log loudly, but the stream is already over
      logger.error(`${this.p.source} cleanup error`, {
        chatId: this.p.chatId,
        error: (e as Error).message,
      });
      track(`${this.p.source}.failed`, {
        "app.chat.id": this.p.chatId,
        "app.chat.error": "cleanup_error",
      });
    }
    clearInterval(this.heartbeat);
    endModelStream(this.p.userId);
    try {
      await releaseChatLock(this.p.lease);
    } catch (e) {
      logger.error(`${this.p.source} lock release failed`, {
        userId: this.p.userId,
        error: (e as Error).message,
      });
    }
  }
}


// ---------------------------------------------------------------------------
// The billed-request module
// ---------------------------------------------------------------------------

export interface BilledRequest {
  /** Where the model call goes: the user's rental, or the shared backend. */
  gpu: DedicatedTarget | null;
  /** The audit thread this request persists into. */
  chatId: string;
  /** The stream lifecycle: meter, stop-loss, heartbeat, teardown. */
  stream: BilledStream;
  /** Persist the assistant row and run the caller's bookkeeping, once. */
  cleanup: (finalize?: (billed: number) => void | Promise<void>) => Promise<void>;
}

export interface OpenBilledRequestOpts {
  source: BilledSource;
  userId: string;
  /** Ledger reference, e.g. "chat:<id>" or "llamaproxy:<id>". */
  debitRef: (chatId: string) => string;
  /**
   * Resolve the audit thread before the gate, or create it after. The chat
   * route knows its thread up front; the llama-ui proxy creates one per
   * completion, so it passes `null` and receives the new id.
   */
  chatId: string | null;
  /** Create the thread (and any prompt row). Runs only when chatId is null. */
  openThread?: () => Promise<string>;
}

/**
 * Open a billed request: pick the target, take the lock and the credit gate,
 * create the audit thread when the caller has none, and build the stream with
 * the same teardown every route uses.
 *
 * Returns the caller's refusal response unchanged when the gate refuses, so a
 * route cannot accidentally turn a 429 or 402 into a 200.
 */
export async function openBilledRequest(
  opts: OpenBilledRequestOpts,
): Promise<BilledRequest | Response> {
  const gpu = await dedicatedTarget(opts.userId);
  const gate = await billedStreamGate(opts.source, opts.userId, gpu);
  if (gate instanceof Response) return gate;

  // The gate now holds the lease. Anything that throws between here and the
  // BilledStream's construction would leave that lease held with no owner, and
  // this user's next send would be refused for the full TTL with no stream
  // running. Release it on every failure path.
  let chatId = opts.chatId;
  if (!chatId) {
    try {
      chatId = (await opts.openThread?.()) ?? null;
    } catch (e) {
      await releaseChatLock(gate.lease).catch(() => undefined);
      throw e;
    }
  }
  if (!chatId) {
    await releaseChatLock(gate.lease).catch(() => undefined);
    throw new Error("billed request needs a chat id or an openThread");
  }

  const stream = new BilledStream({
    source: opts.source,
    userId: opts.userId,
    chatId,
    balance: gate.balance,
    debitRef: opts.debitRef(chatId),
    lease: gate.lease,
    // Dedicated: uptime is billed by the rental clock, so the stream only
    // meters (stop-loss and audit) and keeps the idle deadline alive.
    noDebit: !!gpu,
    onHeartbeat: gpu ? () => gpuControl.touch(opts.userId) : undefined,
  });

  // Register the stream with the pod controller for the whole request,
  // including warmup, so the shared backend cannot idle-stop mid-stream. A
  // dedicated rental has its own clock, and must not hold the shared pod warm
  // for a user who is not using it.
  if (gpu) gpuControl.touch(opts.userId);
  else beginModelStream(opts.userId);

  const cleanup = (finalize?: (billed: number) => void | Promise<void>) =>
    stream.cleanup(finalize);

  return { gpu, chatId, stream, cleanup };
}
