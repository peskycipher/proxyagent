import { randomBytes, scryptSync } from "node:crypto";

/**
 * Synthetic staging seed.
 *
 * Prints SQL; it never runs it. `seed.sh` applies the output to the staging D1
 * database and refuses any other target, so the wrong database is not one
 * flag away from receiving seeded rows here.
 *
 * The balance and the ledger row are written together and agree at the moment
 * of seeding. `users.balance_seconds` is the balance the app reads, and
 * `credit_txns` is the audit trail; a seed that moved only one would make the
 * two disagree with no way to tell which is right.
 *
 * Idempotent: users/chats/ledger update on conflict, messages insert or ignore,
 * so rerunning converges instead of duplicating.
 */

const N = 16384;
const SEED_SECONDS = 3600;

/** Same format as `src/lib/users.ts`: scrypt$N$salt$hash, all hex. */
function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64, { N, r: 8, p: 1 });
  return `scrypt$${N}$${salt.toString("hex")}$${hash.toString("hex")}`;
}

const users = [
  { id: "usr_staging_alice", email: "alice@staging.invalid", password: "staging-alice-pw" },
  { id: "usr_staging_bob", email: "bob@staging.invalid", password: "staging-bob-pw" },
];

const now = Date.now();
const q = (v) => (v === null || v === undefined ? "NULL" : `'${String(v).replace(/'/g, "''")}'`);

const lines = ["PRAGMA foreign_keys = ON;"];

for (const u of users) {
  lines.push(
    `INSERT INTO users (id, email, password_hash, balance_seconds, created_at) ` +
      `VALUES (${q(u.id)}, ${q(u.email)}, ${q(hashPassword(u.password))}, ${SEED_SECONDS}, ${now}) ` +
      `ON CONFLICT(id) DO UPDATE SET email=excluded.email, password_hash=excluded.password_hash, ` +
      `balance_seconds=excluded.balance_seconds;`,
  );
  lines.push(
    `INSERT INTO credit_txns (id, user_id, delta_seconds, reason, ref, created_at) ` +
      `VALUES (${q(`txn_${u.id}_seed`)}, ${q(u.id)}, ${SEED_SECONDS}, 'staging seed', 'staging-seed', ${now}) ` +
      `ON CONFLICT(id) DO UPDATE SET delta_seconds=excluded.delta_seconds, reason=excluded.reason;`,
  );
}

const chatId = "chat_staging_alice_1";
lines.push(
  `INSERT INTO chats (id, user_id, title, created_at) ` +
    `VALUES (${q(chatId)}, ${q(users[0].id)}, 'Staging seed chat', ${now}) ` +
    `ON CONFLICT(id) DO UPDATE SET title=excluded.title;`,
);
for (const [i, role, content] of [
  [1, "user", "Hello from the synthetic staging seed."],
  [2, "assistant", "Seeded reply. Billing and history work end to end here."],
]) {
  lines.push(
    `INSERT OR IGNORE INTO messages (id, chat_id, role, content, created_at) ` +
      `VALUES (${q(`msg_staging_alice_${i}`)}, ${q(chatId)}, ${q(role)}, ${q(content)}, ${now + i});`,
  );
}

console.log(lines.join("\n"));
