import { getDb, newId, type DbStmt } from "@/lib/db";

/**
 * The credit ledger — the one place a balance moves.
 *
 * A balance move is always a pair: the balance row and an append-only
 * `credit_txns` audit row. They are composed into one batch with the
 * affordability guard expressed once, so no path moves a balance without its
 * ledger row, and no path writes a ledger row without moving the balance.
 *
 * One balance: prepaid seconds for the shared model (`users.balance_seconds`).
 * A module that must compose a ledger move inside its own transaction
 * (purchase confirmation) asks for the statements instead of calling the
 * standalone helpers, so the guard still exists once.
 */

const LEDGER_COLUMNS =
  "INSERT INTO credit_txns (id, user_id, delta_seconds, reason, ref, created_at)";
const LEDGER_SQL = `${LEDGER_COLUMNS} VALUES (?,?,?,?,?,?)`;

function ledgerRow(
  userId: string,
  deltaSeconds: number,
  reason: string,
  ref: string | null,
): DbStmt {
  return {
    sql: LEDGER_SQL,
    params: [newId("txn"), userId, deltaSeconds, reason, ref, Date.now()],
  };
}

/** The balance move itself, unguarded, as a credit (+n). */
function moveRow(userId: string, seconds: number): DbStmt {
  return {
    sql: "UPDATE users SET balance_seconds = balance_seconds + ? WHERE id = ?",
    params: [seconds, userId],
  };
}

/** The same move negated, guarded so it cannot overdraw. */
function guardedDebitRow(userId: string, seconds: number): DbStmt {
  return {
    sql: "UPDATE users SET balance_seconds = balance_seconds - ? WHERE id = ? AND balance_seconds >= ?",
    params: [seconds, userId, seconds],
  };
}

/** The ledger row, written only when the guarded debit is affordable. */
function guardedLedgerRow(
  userId: string,
  seconds: number,
  reason: string,
  ref: string | null,
): DbStmt {
  return {
    sql: `${LEDGER_COLUMNS} SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND balance_seconds >= ?)`,
    params: [newId("txn"), userId, -seconds, reason, ref, Date.now(), userId, seconds],
  };
}

function requirePositive(seconds: number, what: string): void {
  if (!Number.isInteger(seconds) || seconds <= 0) {
    throw new Error(`${what} delta must be a positive integer`);
  }
}

/**
 * Statement pair that credits a balance and records the move, for a caller
 * composing its own transaction.
 */
export function creditStatements(
  userId: string,
  seconds: number,
  reason: string,
  ref: string | null = null,
): DbStmt[] {
  requirePositive(seconds, "credit");
  return [moveRow(userId, seconds), ledgerRow(userId, seconds, reason, ref)];
}

/**
 * Statement pair that debits a balance only when affordable. `guardIndex` names
 * the statement whose change count reports whether the debit happened.
 */
export function debitStatements(
  userId: string,
  seconds: number,
  reason: string,
  ref: string | null = null,
): { statements: DbStmt[]; guardIndex: number } {
  requirePositive(seconds, "debit");
  return {
    statements: [
      guardedLedgerRow(userId, seconds, reason, ref),
      guardedDebitRow(userId, seconds),
    ],
    guardIndex: 0,
  };
}

/** The statements that credit, ready to batch. */
export async function credit(
  userId: string,
  seconds: number,
  reason: string,
  ref?: string,
): Promise<void> {
  await (await getDb()).batch(creditStatements(userId, seconds, reason, ref ?? null));
}

/**
 * Atomically debit seconds; throws if the balance would go negative. Both
 * statements carry the same guard, and the guarded ledger row reports whether
 * the move happened, so balance and audit row apply together or not at all.
 */
export async function debit(
  userId: string,
  seconds: number,
  reason: string,
  ref?: string,
): Promise<void> {
  const { statements, guardIndex } = debitStatements(userId, seconds, reason, ref ?? null);
  const res = await (await getDb()).batch(statements);
  if ((res[guardIndex]?.changes ?? 0) === 0) throw new Error("insufficient credits");
}

/** The account balance. A missing user is an error, never a silent zero. */
export async function balanceOf(userId: string): Promise<number> {
  const row = await (await getDb()).get<{ balance_seconds: number }>(
    "SELECT balance_seconds FROM users WHERE id = ?",
    userId,
  );
  if (!row) throw new Error("user not found");
  return row.balance_seconds;
}
