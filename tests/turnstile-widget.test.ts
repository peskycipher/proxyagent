import { describe, expect, it, vi } from "vitest";
import { signUpThenSignIn } from "@/app/signup/signup-form";
import {
  mountCaptchaWidget,
  type CaptchaApi,
  type CaptchaWidget,
} from "@/components/turnstile";

/**
 * The widget module's interface, driven with an injected captcha API. The fake
 * records render/reset/remove and lets a test deliver the callback the real
 * Cloudflare API would call once a challenge is solved.
 */
function fakeCaptchaApi() {
  const calls: string[] = [];
  let options: Record<string, unknown> = {};
  let idSeq = 0;
  const api: CaptchaApi = {
    render: (_el, opts) => {
      options = opts;
      const id = `w${++idSeq}`;
      calls.push(`render:${id}`);
      return id;
    },
    remove: (id) => {
      calls.push(`remove:${id}`);
    },
    reset: (id) => {
      calls.push(`reset:${id}`);
    },
  };
  return {
    api,
    calls,
    /** Deliver a solved token the way the Turnstile API does. */
    solve(token: string) {
      (options.callback as (token: string) => void)(token);
    },
    /** Deliver the API's expiry callback. */
    expire() {
      (options["expired-callback"] as () => void)();
    },
    options: () => options,
  };
}

function mount(overrides: { siteKey?: string; action?: string; onToken?: (t: string) => void } = {}) {
  const fake = fakeCaptchaApi();
  let widget: CaptchaWidget | null = null;
  const onToken = overrides.onToken ?? vi.fn();
  const unload = mountCaptchaWidget({
    load: () => Promise.resolve(true),
    api: () => fake.api,
    container: {} as HTMLElement,
    siteKey: overrides.siteKey ?? "site-key",
    action: overrides.action,
    onToken,
    onWidget: (created) => {
      widget = created;
    },
  });
  const flush = () => Promise.resolve();
  return {
    fake,
    onToken,
    unload,
    flush,
    widget: () => {
      if (!widget) throw new Error("widget was never mounted");
      return widget;
    },
  };
}

describe("captcha widget lifecycle", () => {
  it("renders once with the site key and action", async () => {
    const m = mount({ action: "signup" });
    await m.flush();

    expect(m.fake.calls).toEqual(["render:w1"]);
    expect(m.fake.options()).toMatchObject({ sitekey: "site-key", action: "signup" });
    m.unload();
  });

  it("does not render when the API fails to load", async () => {
    const onFailed = vi.fn();
    const unload = mountCaptchaWidget({
      load: () => Promise.resolve(false),
      api: () => undefined,
      container: {} as HTMLElement,
      siteKey: "site-key",
      onToken: vi.fn(),
      onFailed,
    });
    await Promise.resolve();

    expect(onFailed).toHaveBeenCalledTimes(1);
    unload();
  });
});

describe("asking the widget for a fresh token", () => {
  it("resolves with the token the API delivers, and resets instead of removing", async () => {
    const m = mount();
    await m.flush();

    const request = m.widget().requestToken();
    expect(m.fake.calls).toEqual(["render:w1", "reset:w1"]);

    m.fake.solve("fresh-token");

    await expect(request).resolves.toBe("fresh-token");
    // The widget is still alive: a reset never removes it.
    expect(m.fake.calls).not.toContain("remove:w1");
    expect(m.fake.calls.filter((c) => c.startsWith("render:"))).toHaveLength(1);
    m.unload();
  });

  it("reports the token through onToken as well as the request", async () => {
    const onToken = vi.fn();
    const m = mount({ onToken });
    await m.flush();

    const request = m.widget().requestToken();
    m.fake.solve("fresh-token");

    await expect(request).resolves.toBe("fresh-token");
    expect(onToken).toHaveBeenCalledWith("fresh-token");
    m.unload();
  });

  it("rejects after its timeout and leaves the widget usable for a later request", async () => {
    vi.useFakeTimers();
    try {
      const m = mount();
      await vi.advanceTimersByTimeAsync(0);

      const request = m.widget().requestToken(5_000);
      const assertion = expect(request).rejects.toThrow(/timed out/);
      await vi.advanceTimersByTimeAsync(5_000);
      await assertion;

      // The widget was not removed by the failed request.
      expect(m.fake.calls).toEqual(["render:w1", "reset:w1"]);

      // A late solve still reaches onToken; the failed request left the widget
      // itself intact.
      m.fake.solve("late-token");
      expect(m.onToken).toHaveBeenCalledWith("late-token");

      const second = m.widget().requestToken(5_000);
      expect(m.fake.calls).toEqual(["render:w1", "reset:w1", "reset:w1"]);
      m.fake.solve("later-token");
      await expect(second).resolves.toBe("later-token");
      m.unload();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a request made after the widget is gone", async () => {
    const m = mount();
    await m.flush();
    const widget = m.widget();

    m.unload();

    await expect(widget.requestToken()).rejects.toThrow(/destroyed/);
  });
});

describe("captcha widget teardown", () => {
  it("removes the widget on unmount", async () => {
    const m = mount();
    await m.flush();

    m.unload();

    expect(m.fake.calls).toEqual(["render:w1", "remove:w1"]);
  });

  it("removes the widget only once even if teardown runs twice", async () => {
    const m = mount();
    await m.flush();

    m.unload();
    m.unload();

    expect(m.fake.calls.filter((c) => c.startsWith("remove:"))).toEqual(["remove:w1"]);
  });

  it("rejects a pending token request when the widget is torn down", async () => {
    const m = mount();
    await m.flush();

    const request = m.widget().requestToken();
    const assertion = expect(request).rejects.toThrow(/destroyed/);
    m.unload();

    await assertion;
    expect(m.fake.calls).toEqual(["render:w1", "reset:w1", "remove:w1"]);
  });
});

describe("signup after a successful create", () => {
  const okSignup = () =>
    Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));

  it("signs in with the fresh token the widget delivers", async () => {
    const signInWithCredentials = vi.fn().mockResolvedValue({});
    const requestToken = vi.fn().mockResolvedValue("fresh-token");

    const result = await signUpThenSignIn({
      email: "a@example.com",
      password: "password123",
      captchaToken: "signup-token",
      captcha: { requestToken },
      signup: (body) => {
        expect(body).toMatchObject({ email: "a@example.com", turnstileToken: "signup-token" });
        return okSignup();
      },
      signInWithCredentials,
    });

    expect(requestToken).toHaveBeenCalledTimes(1);
    expect(signInWithCredentials).toHaveBeenCalledWith({
      email: "a@example.com",
      password: "password123",
      turnstileToken: "fresh-token",
      redirect: false,
    });
    expect(result).toEqual({ destination: "/portal" });
  });

  it("sends the request through to the widget rather than polling a stored token", async () => {
    // A second signup in the same page must get a second token from the
    // widget; a cached ref would repeat the spent one.
    const requestToken = vi.fn()
      .mockResolvedValueOnce("first-fresh")
      .mockResolvedValueOnce("second-fresh");
    const signInWithCredentials = vi.fn().mockResolvedValue({});

    for (let attempt = 0; attempt < 2; attempt++) {
      await signUpThenSignIn({
        email: "a@example.com",
        password: "password123",
        captchaToken: `spent-${attempt}`,
        captcha: { requestToken },
        signup: okSignup,
        signInWithCredentials,
      });
    }

    expect(requestToken).toHaveBeenCalledTimes(2);
    expect(signInWithCredentials.mock.calls.map(([body]) => body.turnstileToken)).toEqual([
      "first-fresh",
      "second-fresh",
    ]);
  });

  it("signs in with no token when captcha is not configured", async () => {
    const signInWithCredentials = vi.fn().mockResolvedValue({});

    const result = await signUpThenSignIn({
      email: "a@example.com",
      password: "password123",
      captchaToken: "",
      captcha: null,
      signup: (body) => {
        expect(body).not.toHaveProperty("turnstileToken");
        return okSignup();
      },
      signInWithCredentials,
    });

    expect(signInWithCredentials).toHaveBeenCalledWith({
      email: "a@example.com",
      password: "password123",
      turnstileToken: "",
      redirect: false,
    });
    expect(result).toEqual({ destination: "/portal" });
  });

  it("shows the signup error and does not sign in", async () => {
    const signInWithCredentials = vi.fn();
    const requestToken = vi.fn();

    const result = await signUpThenSignIn({
      email: "a@example.com",
      password: "password123",
      captchaToken: "signup-token",
      captcha: { requestToken },
      signup: () =>
        Promise.resolve(new Response(JSON.stringify({ error: "Email taken" }), { status: 400 })),
      signInWithCredentials,
    });

    expect(result).toEqual({ destination: "", error: "Email taken" });
    expect(signInWithCredentials).not.toHaveBeenCalled();
    expect(requestToken).not.toHaveBeenCalled();
  });

  it("falls back to the login page when the fresh token request rejects", async () => {
    const signInWithCredentials = vi.fn();

    const result = await signUpThenSignIn({
      email: "a@example.com",
      password: "password123",
      captchaToken: "signup-token",
      captcha: { requestToken: () => Promise.reject(new Error("captcha token request timed out")) },
      signup: okSignup,
      signInWithCredentials,
    });

    expect(result).toEqual({ destination: "/login" });
    expect(signInWithCredentials).not.toHaveBeenCalled();
  });

  it("falls back to the login page when the sign-in is rejected", async () => {
    const result = await signUpThenSignIn({
      email: "a@example.com",
      password: "password123",
      captchaToken: "signup-token",
      captcha: { requestToken: () => Promise.resolve("fresh-token") },
      signup: okSignup,
      signInWithCredentials: () => Promise.resolve({ error: "CredentialsSignin" }),
    });

    expect(result).toEqual({ destination: "/login" });
  });
});
