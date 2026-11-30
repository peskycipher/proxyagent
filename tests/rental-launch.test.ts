import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { ONSTARTUP_SCRIPT } from "@/lib/gpu/onstartup-script";
import { launchScript } from "@/lib/gpu/launch";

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

describe("launchScript (the shell built from its inputs, no network)", () => {
  it("exports the context before the script that reads it", () => {
    // setup.sh reads RENTAL_CONTEXT while it runs, so an export placed after
    // it leaves the window at the fallback however the model row was set.
    const shell = launchScript({ apiKey: "k", servedName: "Served", contextTokens: 8192 });
    const exportAt = shell.indexOf("export RENTAL_CONTEXT=");
    const launchAt = shell.indexOf("./setup.sh");
    expect(exportAt).toBeGreaterThan(-1);
    expect(launchAt).toBeGreaterThan(exportAt);
    expect(shell).toContain('export RENTAL_CONTEXT="8192"');
  });

  it("leaves the context unset when the model captured none", () => {
    const shell = launchScript({ apiKey: "k", servedName: "Served" });
    expect(shell).not.toContain("export RENTAL_CONTEXT=");
    expect(shell).toContain('RENTAL_CONTEXT="${RENTAL_CONTEXT:-262144}"');
  });

  it("serves the name it is given, so the proxy's model name matches", () => {
    // The chat proxy sends the offered model's name as `model`. A hardcoded
    // alias in the script meant every admin-added model answered with the
    // built-in name and the proxy got "model not found".
    const shell = launchScript({ apiKey: "k", servedName: "Owner's Model" });
    expect(shell).toContain(`export MODEL_NAME=${JSON.stringify("Owner's Model")}`);
    // The script must consume that export rather than its own literal.
    expect(shell).toMatch(/os\.environ\.get\("SERVED_NAME"\)/);
    expect(shell).toMatch(/^export SERVED_NAME=/m);
  });

  it("puts the API key and every export ahead of the script", () => {
    const shell = launchScript({
      apiKey: "secret",
      servedName: "Served",
      hfRepo: "owner/repo",
      modelFiles: ["a.gguf", "b.gguf"],
      contextTokens: 32768,
      parallel: 2,
    });
    const launchAt = shell.indexOf("./setup.sh");
    for (const line of ["export API_KEY=", "export MODEL_NAME=", "export HF_REPO=", "export MODEL_FILES=", "export RENTAL_CONTEXT=", "export RENTAL_PARALLEL="]) {
      const at = shell.indexOf(line);
      expect(at).toBeGreaterThan(-1);
      expect(at).toBeLessThan(launchAt);
    }
    expect(shell).toContain('export MODEL_FILES="a.gguf b.gguf"');
    expect(shell).toContain('export RENTAL_PARALLEL="2"');
  });

  it("quotes a name a naive shell assignment would break", () => {
    // Model names carry apostrophes and ampersands; a bare NAME=value would
    // split or expand them.
    const tricky = "Bob's Model & Co / 8B";
    const shell = launchScript({ apiKey: "k", servedName: tricky });
    expect(shell).toContain(`export MODEL_NAME=${JSON.stringify(tricky)}`);
    const res = spawnSync("bash", ["-n"], { input: shell, encoding: "utf8" });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
  });
});
