import { describe, expect, it } from "vitest";
import { sqlStatements, SCHEMA } from "@/lib/db";

// Regression: SCHEMA was split on ";" without stripping "--" comments. A
// comment whose prose contained a semicolon ("advances billed_upto; the
// UserPodController alarm loop ...") split mid-sentence, so the tail was
// prepared as SQL. The whole D1 batch then failed and every table declared
// after that comment was never created (user_pods, gpu_start_leases, ...),
// 500ing every D1-backed route.
describe("SCHEMA statement splitting", () => {
  const statements = sqlStatements(SCHEMA);

  it("emits only executable SQL, never comment prose", () => {
    const nonSql = statements.filter(
      (s) => !/^(CREATE|INSERT|UPDATE|DELETE|ALTER|PRAGMA)/i.test(s),
    );
    expect(nonSql).toEqual([]);
  });

  it("keeps every table the app queries", () => {
    const sql = statements.join(";\n");
    for (const table of [
      "users",
      "purchases",
      "credit_txns",
      "chats",
      "messages",
      "chat_locks",
      "linked_accounts",
      "gpu_balances",
      "user_pods",
      "gpu_start_leases",
    ]) {
      expect(sql, `${table} missing`).toMatch(
        new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`),
      );
    }
  });

  it("does not split on a semicolon inside a comment", () => {
    const parts = sqlStatements("-- a; b\nCREATE TABLE t (x TEXT);\n-- c; d\n");
    expect(parts).toEqual(["CREATE TABLE t (x TEXT)"]);
  });
});
