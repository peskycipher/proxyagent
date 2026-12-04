/**
 * Shared billing-stream lifecycle for /api/chat and the /llama-ui completion
 * proxy: per-account chat lock, balance gate, stop-loss abort capped at the
 * admission balance, lock heartbeat, and the once-guarded teardown —
 * billable seconds, debit, route finalize, release the lock. The upstream
 * stream is read by one shared pump here (pumpOpenAiSse, and its byte-
 * forwarding twin pipeOpenAiSse), so the delta loop, the captured transcript
 * text, and the stop-loss signal are written and tested once; routes only
 * translate deltas into their own output. The lifecycle lives here so
 * billing/lock semantics change in exactly one place.
 *
 * Billing basis: model time only (ADR-0001). The clock starts when the
 * upstream accepts the request and stops at teardown; warmup, page-open
 * time, and idle tabs are never billed.
 */
import { openClock, clockSeconds, clockRemainingMs, type BillingClock } from "@/lib/chat/billable-seconds";
import {
  acquireChatLock,
  releaseChatLock,
  renewChatLock,
  type ChatLockLease,
  CHAT_LOCK_RENEW_INTERVAL_MS,
} from "@/lib/chat/chat-lock";
import { balanceSeconds, debit } from "@/lib/credits";
import { logger } from "@/lib/logger";
import { track } from "@/lib/telemetry";
import { newId, type Db } from "@/lib/db";

export type BilledSource = "chat" | "llamaproxy";

export interface OpenAiSseDelta {
  content?: string;
  reasoning_content?: string;
}

/**
 * Parse one OpenAI-compatible SSE `data:` line into its delta. Returns null
 * for non-`data:` lines, the `[DONE]` sentinel, and malformed JSON — callers
 * skip nulls. `pumpOpenAiSse`/`pipeOpenAiSse` report each parsed delta to their
 * observer; only `content` is captured as assistant text.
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

/** Called once per parsed delta, in stream order (reasoning included). */
export type DeltaObserver = (delta: OpenAiSseDelta) => void;

export interface PumpOpts {
  /** Abort ends the upstream read; the pump resolves with what it captured. */
  signal?: AbortSignal;
  /** Every parsed delta, content or reasoning, in order. */
  onDelta?: DeltaObserver;
  /** A chunk arrived from upstream (both pumps report before forwarding). */
  onChunk?: () => void;
  /** A read failed before the body ended. Aborts are not errors. */
  onError?: (error: Error) => void;
}

/**
 * The one OpenAI SSE reader both billed routes drive their upstream through.
 * Splits the decoded text on newlines, carrying the partial tail across
 * chunks, and reports each parsed delta to the observer.
 */
class SseDeltaParser {
  private buffer = "";
  private text = "";
  constructor(private readonly onDelta?: DeltaObserver) {}

  push(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) this.line(line);
  }

  /** Flush a final line that arrived without its newline, then return text. */
  end(): string {
    const trailing = this.buffer;
    this.buffer = "";
    if (trailing) this.line(trailing);
    return this.text;
  }

  private line(line: string): void {
    const delta = openAiSseDelta(line);
    if (!delta) return;
    // Content only: reasoning_content is never transcript or audit text.
    if (delta.content) this.text += delta.content;
    this.onDelta?.(delta);
  }
}

/**
 * Read an OpenAI-compatible SSE body, reporting each delta in order and
 * resolving with the concatenated assistant content (reasoning excluded).
 *
 * Never rejects: an abort ends the loop early and a read failure is reported
 * through `opts.onError`; both resolve with the content captured so far so the
 * caller's teardown always runs.
 */
export async function pumpOpenAiSse(
  body: ReadableStream<Uint8Array>,
  opts: PumpOpts = {},
): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseDeltaParser(opts.onDelta);
  const signal = opts.signal;
  if (signal?.aborted) {
    await reader.cancel().catch(() => undefined);
    return "";
  }
  // A pending read does not reliably settle when the body is cancelled or
  // errored from the abort path (fetch may error a body whose cancel is in
  // flight, and that error is dropped). Race the read against the signal so an
  // abort always ends the loop — this is the stop-loss path.
  const { promise: aborted, resolve: markAborted } = Promise.withResolvers<void>();
  const abort = () => {
    markAborted();
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      const read = reader.read().catch((e) => {
        if (!signal?.aborted) opts.onError?.(e as Error);
        return { done: true, value: undefined } as ReadableStreamReadResult<Uint8Array>;
      });
      const chunk = await Promise.race([read, aborted.then(() => null)]);
      if (!chunk || chunk.done) break;
      opts.onChunk?.();
      parser.push(decoder.decode(chunk.value, { stream: true }));
    }
    parser.push(decoder.decode());
  } finally {
    signal?.removeEventListener("abort", abort);
  }
  return parser.end();
}

export interface PipedBilledStream {
  /** Byte-identical copy of the body: same chunks, same order, same bytes. */
  stream: ReadableStream<Uint8Array>;
  /** Assistant content captured from that copy; settles once it ends. */
  content: Promise<string>;
}

/**
 * Byte-forwarding twin of `pumpOpenAiSse` for routes that must not rewrite the
 * upstream SSE body (llama-ui's WebUI is a native OpenAI SSE client). The
 * output carries the source's chunks untouched while the same parser captures
 * the deltas, so parsing and metering are exercised by one loop.
 *
 * `content` settles exactly once — on normal end, read failure, abort, or
 * consumer cancellation — so teardown cannot be skipped or run twice.
 */
export function pipeOpenAiSse(
  body: ReadableStream<Uint8Array>,
  opts: PumpOpts = {},
): PipedBilledStream {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseDeltaParser(opts.onDelta);
  const { promise: content, resolve } = Promise.withResolvers<string>();
  const signal = opts.signal;
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let finished = false;

  /** End the copy once: flush the parser, settle content, close the output. */
  const finish = (error?: Error) => {
    if (finished) return;
    finished = true;
    signal?.removeEventListener("abort", abort);
    parser.push(decoder.decode());
    resolve(parser.end());
    if (error && !signal?.aborted) opts.onError?.(error);
    try {
      controller?.close();
    } catch {
      /* consumer already cancelled or the stream already closed */
    }
  };

  const { promise: aborted, resolve: markAborted } = Promise.withResolvers<void>();
  const abort = () => {
    markAborted();
    void reader.cancel().catch(() => undefined);
    finish();
  };

  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    },
    async pull() {
      const read = reader.read().catch((e) => {
        finish(e as Error);
        return null;
      });
      // Same reason as pumpOpenAiSse: an abort must end the copy even when the
      // source's pending read never settles after cancel.
      const chunk = await Promise.race([read, aborted.then(() => null)]);
      if (finished) return;
      if (!chunk || chunk.done) {
        finish();
        return;
      }
      opts.onChunk?.();
      parser.push(decoder.decode(chunk.value, { stream: true }));
      controller?.enqueue(chunk.value); // untouched bytes, untouched order
    },
    cancel(reason) {
      void reader.cancel(reason).catch(() => undefined);
      finish();
    },
  });

  return { stream, content };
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
 */
export async function billedStreamGate(
  source: BilledSource,
  userId: string,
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
  const balance = await balanceSeconds(userId);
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
  private clock: BillingClock | null = null;
  private stopLoss?: ReturnType<typeof setTimeout>;
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private cleanedUp = false;

  constructor(private p: BilledStreamOpts) {
    // The stop-loss is armed when billing starts, not at construction: a
    // clock that bills nothing must not be capped by the balance it is not
    // spending. Warmup can legitimately run for minutes with no charge.
    // Keep the chat lock alive while the stream runs, renewing well inside
    // its TTL so a minutes-long stream never expires mid-flight.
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
    }, CHAT_LOCK_RENEW_INTERVAL_MS);
  }

  /**
   * Billing starts when the upstream accepts the request. Both routes call
   * this at the same point, so a reply's wait and its tokens are charged on
   * one rule. Idempotent; the stop-loss is armed here, never at construction.
   */
  startMetering(): void {
    if (this.clock) return;
    this.clock = openClock(this.p.balance);
    this.stopLoss = setTimeout(
      () => this.aborter.abort(),
      Math.max(1, clockRemainingMs(this.clock)),
    );
  }

  /**
   * Idempotent teardown: stop billing, debit actual usage, run `finalize`
   * (transcript persistence / final SSE events), then release the lock. The
   * lock is released even when billing failed — a stuck lock would block this
   * user's next message until the TTL lapses.
   *
   * Billing is one call into the billable-seconds module: whole seconds from
   * metering start, capped at the admission balance. The cap is why teardown
   * can never be skipped by a refused debit.
   */
  async cleanup(
    finalize?: (billed: number) => void | Promise<void>,
  ): Promise<void> {
    if (this.cleanedUp) return;
    this.cleanedUp = true;
    clearTimeout(this.stopLoss);
    let billed = 0;
    try {
      // The clock was opened at the admission balance; billing never exceeds
      // it, so the guarded debit always has the seconds it is asked for and
      // teardown always completes.
      billed = this.clock ? clockSeconds(this.clock) : 0;
      if (billed > 0) await debit(this.p.userId, billed, this.p.debitRef);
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
 * Open a billed request: take the lock and the credit gate, create the audit
 * thread when the caller has none, and build the stream with the same
 * teardown every route uses.
 *
 * Returns the caller's refusal response unchanged when the gate refuses, so a
 * route cannot accidentally turn a 429 or 402 into a 200.
 */
export async function openBilledRequest(
  opts: OpenBilledRequestOpts,
): Promise<BilledRequest | Response> {
  const gate = await billedStreamGate(opts.source, opts.userId);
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
  });

  const cleanup = (finalize?: (billed: number) => void | Promise<void>) =>
    stream.cleanup(finalize);

  return { chatId, stream, cleanup };
}
