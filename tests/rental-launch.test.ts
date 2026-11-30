import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { ONSTARTUP_SCRIPT } from "@/lib/gpu/onstartup-script";

/**
 * The rental launch line is generated shell shipped to vast.ai, so a bad edit
 * only shows up as a failed rental. Pin the parts that decide how many users one
 * rental can serve and how much context each of them gets.
 */
describe("rental launch (Strata setup.sh)", () => {
  it("takes context and slot count from the environment, with safe defaults", () => {
    // The fallback matches the built-in catalog's native window; the
    // provisioner overrides it with the offered model's captured context.
    expect(ONSTARTUP_SCRIPT).toContain('RENTAL_CONTEXT="${RENTAL_CONTEXT:-262144}"');
    expect(ONSTARTUP_SCRIPT).toContain('export RENTAL_PARALLEL="${RENTAL_PARALLEL:-1}"');
    expect(ONSTARTUP_SCRIPT).toContain('--context "$RENTAL_CONTEXT"');
  });

  it("no longer hardcodes the 262144 context", () => {
    // 262144 per slot is what made a second slot unaffordable; it is now opt-in.
    expect(ONSTARTUP_SCRIPT).not.toContain("--context 262144");
  });

  it("exports the slot count, because the quoted heredoc only sees exports", () => {
    const heredocAt = ONSTARTUP_SCRIPT.indexOf("python3 - <<'PY'");
    expect(heredocAt).toBeGreaterThan(-1);
    const before = ONSTARTUP_SCRIPT.slice(0, heredocAt);
    // `export` must appear, or os.environ.get("RENTAL_PARALLEL") reads nothing.
    expect(before).toMatch(/^export RENTAL_PARALLEL=/m);
    const after = ONSTARTUP_SCRIPT.slice(heredocAt);
    expect(after).toContain('os.environ.get("RENTAL_PARALLEL"');
  });

  it("writes the slot count into the model config Strata reads", () => {
    expect(ONSTARTUP_SCRIPT).toContain('cfg["parallel"] = int(os.environ.get("RENTAL_PARALLEL", "1"))');
  });

  it("keeps the text serve path and a required API key", () => {
    expect(ONSTARTUP_SCRIPT).toContain("--vision no");
    expect(ONSTARTUP_SCRIPT).toContain("--api-key ");
    expect(ONSTARTUP_SCRIPT).toContain("API_KEY required");
  });

  it("is valid bash, with shell variables still live in it", () => {
    // A mis-escaped `${...}` either interpolates at build time (crashing the
    // module) or leaves a stray backslash in the shipped script. Both are
    // caught here instead of by a rental that never comes up.
    const res = spawnSync("bash", ["-n"], { input: ONSTARTUP_SCRIPT, encoding: "utf8" });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    // The auth header must expand in the shell, not have been resolved by TS.
    expect(ONSTARTUP_SCRIPT).toContain('Authorization: Bearer ${API_KEY}');
  });

  it("reports the window and slot count the engine actually runs with", () => {
    // --context is the total and --parallel divides it, so a raised slot count
    // silently shrinks each conversation unless the rental log says so.
    expect(ONSTARTUP_SCRIPT).toContain("/props");
    expect(ONSTARTUP_SCRIPT).toContain('"effective context"');
    expect(ONSTARTUP_SCRIPT).toContain('p.get("total_slots")');
  });
});
