import { getDb } from "@/lib/db";
import { balanceOf, credit as ledgerCredit, debit as ledgerDebit } from "@/lib/ledger";

/**
 * Account-balance view of the ledger.
 *
 * The ledger owns every balance move; this module is the interface the chat,
 * presence, and purchase paths use, so call sites do not repeat the balance
 * kind.
 */

/** Atomically add seconds to the account balance. */
export async function credit(
  userId: string,
  deltaSeconds: number,
  reason: string,
  ref?: string,
): Promise<void> {
  await ledgerCredit(userId, deltaSeconds, reason, ref);
}

/** Atomically debit seconds; throws if the balance would go negative. */
export async function debit(
  userId: string,
  deltaSeconds: number,
  reason: string,
  ref?: string,
): Promise<void> {
  await ledgerDebit(userId, deltaSeconds, reason, ref);
}

export async function balanceSeconds(userId: string): Promise<number> {
  return balanceOf(userId);
}

export async function txnsFor(
  userId: string,
): Promise<Array<{ delta_seconds: number; reason: string; created_at: number }>> {
  return (await getDb()).all<{ delta_seconds: number; reason: string; created_at: number }>(
    "SELECT delta_seconds, reason, created_at FROM credit_txns WHERE user_id = ? ORDER BY created_at ASC",
    userId,
  );
}
