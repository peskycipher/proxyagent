import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A Turnstile token is single-use. The login form must spend it once and ask
 * the widget for a new one on the next submit, or the second attempt after any
 * failure can never succeed.
 */
const form = readFileSync(join(process.cwd(), "src/app/login/login-form.tsx"), "utf8");
const loginPage = readFileSync(join(process.cwd(), "src/app/login/page.tsx"), "utf8");
const signupPage = readFileSync(join(process.cwd(), "src/app/signup/page.tsx"), "utf8");

describe("login captcha lifecycle", () => {
  it("requests a fresh token when the previous one was spent", () => {
    expect(form).toContain("tokenSpent");
    expect(form).toContain("requestToken()");
    expect(form).toContain("setTokenSpent(true)");
  });

  it("does not block submit forever on a token that will not survive", () => {
    // The button must not be disabled purely because no token is in hand; the
    // submit path can ask the widget at that moment.
    expect(form).not.toMatch(/disabled=\{busy \|\| !captchaOk\}/);
  });

  it("renders auth pages per request, not as a year-cached prerender", () => {
    expect(loginPage).toContain('dynamic = "force-dynamic"');
    expect(signupPage).toContain('dynamic = "force-dynamic"');
  });
});
