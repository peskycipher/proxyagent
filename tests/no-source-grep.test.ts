import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * CODING_STANDARDS.md §2: a test asserts a value, not a source string.
 *
 * Grep-based assertions over `src/` pass while the value they name is wrong,
 * and break on refactors that change nothing. They are allowed only for a
 * generated artefact whose text IS the product. This gate makes that rule
 * mechanical, because review cannot see the violation in a diff.
 *
 * To allow a file, add it to ALLOWED with the generated artefact it asserts on.
 * There is no allowlist entry today; every current test drives real behaviour.
 */

const ALLOWED = new Map<string, string>([]);

const TESTS_DIR = path.join(process.cwd(), "tests");

/**
 * A test reads source when it calls readFileSync (or readFile) on a path under
 * `src/`. It may read its own fixtures, `package.json`, or `docs/`.
 */
function readsSourceForAssertion(source: string): boolean {
  const readCalls = source.matchAll(
    /(?:readFileSync|readFileSyncSync|readFile)\(\s*["'`]([^"'`]+)["'`]/g,
  );
  for (const match of readCalls) {
    const target = match[1] ?? "";
    if (target.startsWith("src/") || target.startsWith("./src/")) return true;
  }
  return false;
}

function testFiles(): string[] {
  return readdirSync(TESTS_DIR)
    .filter((name) => name.endsWith(".test.ts"))
    .sort();
}

describe("no test asserts on src/ source text", () => {
  it("has no grep-style assertions over application source", () => {
    const offenders = testFiles().filter((name) => {
      if (ALLOWED.has(name)) return false;
      return readsSourceForAssertion(readFileSync(path.join(TESTS_DIR, name), "utf8"));
    });

    expect(
      offenders,
      "These tests read src/ and assert on its text. Call the module and assert\n" +
        "what it returns instead (CODING_STANDARDS.md §2). Allowed only for a\n" +
        "generated artefact whose text is the product; add it to ALLOWED with a reason.",
    ).toEqual([]);
  });

  it("detects the pattern it bans", () => {
    // Proves the gate can fail: without this, a broken detector reads as a
    // clean tree forever. The paths are assembled so this fixture is not
    // itself a src/ read.
    const srcRead = 'const s = readFileSync("' + ["src", "lib", "pricing.ts"].join("/") + '", "utf8");';
    const docRead = 'const s = readFileSync("' + ["docs", "note.md"].join("/") + '", "utf8");';
    expect(readsSourceForAssertion(srcRead)).toBe(true);
    expect(readsSourceForAssertion(docRead)).toBe(false);
  });

  it("allowlist entries name an existing test file", () => {
    for (const name of ALLOWED.keys()) {
      expect(testFiles(), `${name} is allowlisted but does not exist`).toContain(name);
    }
  });
});
