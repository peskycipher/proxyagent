import { balanceOf, credit as ledgerCredit, debit as ledgerDebit } from "@/lib/ledger";

/**
 * Account-balance view of the ledger.
 *
 * The ledger owns every balance move; this module is the account-kind
 * interface the chat and presence paths use, so call sites do not repeat the
 * balance kind. Pack balances use the same ledger through `lib/gpu/store.ts`.
 */

/** Atomically add seconds to an account balance. */
export async function credit(
  userId: string,
  deltaSeconds: number,
  reason: string,
  ref?: string,
): Promise<void> {
  await ledgerCredit(userId, { kind: "account" }, deltaSeconds, reason, ref);
}

/** Atomically debit seconds; throws if the balance would go negative. */
export async function debit(
  userId: string,
  deltaSeconds: number,
  reason: string,
  ref?: string,
): Promise<void> {
  await ledgerDebit(userId, { kind: "account" }, deltaSeconds, reason, ref);
}

export async function balanceSeconds(userId: string): Promise<number> {
  return balanceOf(userId, { kind: "account" });
}

export async function txnsFor(
  userId: string,
): Promise<Array<{ delta_seconds: number; reason: string; created_at: number }>> {
  const { getDb } = await import("@/lib/db");
  return (await getDb()).all<{ delta_seconds: number; reason: string; created_at: number }>(
    "SELECT delta_seconds, reason, created_at FROM credit_txns WHERE user_id = ? ORDER BY created_at ASC",
    userId,
  );
}
