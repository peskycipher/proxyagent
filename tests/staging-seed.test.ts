import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

/** The seed is SQL printed by a script; this runs it and inspects the output. */
const sql = execFileSync(process.execPath, [join(process.cwd(), "scripts/staging/seed.mjs")], {
  encoding: "utf8",
});

describe("synthetic staging seed", () => {
  it("gives each seeded user a balance and a matching audit row", () => {
    // A seed that moved one and not the other would leave the app's balance
    // disagreeing with its own ledger, with no way to tell which is right.
    for (const id of ["usr_staging_alice", "usr_staging_bob"]) {
      expect(sql).toContain(`VALUES ('${id}',`);
      expect(sql).toContain(`'txn_${id}_seed'`);
    }
    expect((sql.match(/balance_seconds/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("converges on rerun instead of duplicating rows", () => {
    // Users, chats, and ledger rows update in place; messages are insert-or-ignore.
    expect(sql).toContain("ON CONFLICT(id) DO UPDATE");
    expect(sql).toContain("INSERT OR IGNORE INTO messages");
  });

  it("uses the app's own password hash format", () => {
    expect(sql).toMatch(/scrypt\$16384\$[0-9a-f]{32}\$[0-9a-f]{128}/);
  });
});
