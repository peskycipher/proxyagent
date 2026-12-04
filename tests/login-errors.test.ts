import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The credentials provider must distinguish a captcha failure from a wrong
 * password. This holds the two halves together: the route throws a coded
 * CredentialsSignin, and the form maps that code instead of printing the
 * password copy.
 */
const auth = readFileSync(join(process.cwd(), "src/auth.ts"), "utf8");
const form = readFileSync(join(process.cwd(), "src/app/login/login-form.tsx"), "utf8");

describe("login failure reporting", () => {
  it("throws a coded CredentialsSignin for a captcha failure", () => {
    expect(auth).toContain("new CredentialsSignin");
    expect(auth).toContain('"captcha_missing"');
    expect(auth).toContain('"captcha_invalid"');
    // A bare Error is what Auth.js turns into ?error=Configuration.
    expect(auth).not.toMatch(/throw new Error\(turnstileErrorMessage/);
  });

  it("maps the captcha codes to their own messages", () => {
    expect(form).toContain("captcha_missing:");
    expect(form).toContain("captcha_invalid:");
    expect(form).toContain("LOGIN_ERRORS[res.code");
  });
});
