/**
 * The Monero network's confirmation count, read server-side.
 *
 * Why this exists at all: BTCPay stores the count (`Payments.Blob2.details.
 * confirmationCount`) and never serialises it into its Greenfield API, so the
 * app cannot learn it from the rail that owns the money. The only public source
 * is a block explorer, and asking the browser to read one is wrong for two
 * reasons: it hands a buyer's IP to a third party on every tick, and it fails
 * silently when the explorer does.
 *
 * So the read lives here, on the server, under five rules:
 *
 *  1. Fixed host. The target is a constant, never derived from the request.
 *  2. Our id in, our id out. The caller passes a purchase id; this resolves the
 *     transaction id from the purchase this server already stored. No URL, no
 *     txid, and no arbitrary host can enter the fetch.
 *  3. Cached one block time per transaction. Confirmations change at most once
 *     per block (about 2 minutes), so a faster poll is pure waste and rate-limit
 *     risk. The cache also collapses many viewers of one invoice into one call.
 *  4. Unknown is not zero. A failed or unparseable read returns null, and the
 *     caller must render "we were not told", never "0 of 10".
 *  5. Bounded. A short timeout keeps a slow explorer from stacking requests
 *     behind our five-second poll.
 */

/** The one explorer this reads. A constant on purpose: see rule 1. */
const EXPLORER = "https://xmrchain.net/api/transaction";

/** One block is about two minutes; a count cannot change faster than that. */
const CACHE_TTL_MS = 120_000;

/** Well under the client's five-second poll, so requests cannot pile up. */
const TIMEOUT_MS = 3_000;

export interface ConfirmationReading {
  /** Blocks on top of the transaction's block. Null when unknown. */
  confirmations: number | null;
  /** The chain tip the explorer reported, for showing progress honestly. */
  chainHeight: number | null;
}

type Entry = { value: ConfirmationReading; at: number };

/**
 * Per-isolate cache. Deliberately not shared across isolates: a cold isolate
 * paying one 1.2 s read is cheaper than the machinery to coordinate them, and
 * correctness does not depend on this cache existing.
 */
const cache = new Map<string, Entry>();

/** Only a 64-hex transaction id is ever put in a URL. */
const TXID = /^[0-9a-f]{64}$/i;

/**
 * Parse the explorer's payload at the boundary.
 *
 * The documented shape is `{ data: { confirmations, current_height, ... } }`,
 * but this is a third party and the shape is not ours to trust. Anything that
 * does not match returns null, which the caller reports as unknown.
 */
export function parseExplorer(body: unknown): ConfirmationReading | null {
  const data = (body as { data?: unknown } | null)?.data;
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;

  const confirmations = toCount(record.confirmations);
  if (confirmations === null) return null;
  const chainHeight = toCount(record.current_height);
  return { confirmations, chainHeight };
}

function toCount(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value ?? NaN);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * Read the confirmation count for a transaction id, using the cache.
 *
 * Returns null whenever the answer is not known with confidence. A caller must
 * treat that as "still waiting", not as zero confirmations.
 */
export async function readConfirmations(
  transactionId: string | null | undefined,
  now: number = Date.now(),
): Promise<ConfirmationReading | null> {
  if (!transactionId || !TXID.test(transactionId)) return null;

  const hit = cache.get(transactionId);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.value;

  try {
    const res = await fetch(`${EXPLORER}/${transactionId}`, {
      // No redirects: an explorer that bounces us elsewhere is not the source we
      // audited, and a followed Location would widen rule 1.
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
    if (!res.ok) return null;
    const parsed = parseExplorer(await res.json().catch(() => null));
    if (!parsed) return null;
    cache.set(transactionId, { value: parsed, at: now });
    return parsed;
  } catch {
    // A timeout, a network failure, or a bad payload. Unknown, not zero.
    return null;
  }
}

/** Drop one transaction's cached count (tests, and a settled purchase). */
export function forgetConfirmations(transactionId: string): void {
  cache.delete(transactionId);
}
