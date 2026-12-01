"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { signIn } from "next-auth/react";
import GitHubMark from "@/components/github-mark";
import GoogleMark from "@/components/google-mark";
import Turnstile, { type CaptchaTokenSource } from "@/components/turnstile";

/** Credentials sign-in result the flow reacts to. */
type SignInResult = { error?: string } | undefined;

/**
 * Create the account, then sign in. The signup token is spent by siteverify,
 * so with captcha enabled a fresh solve is requested from the live widget; the
 * returned destination is where the browser goes next.
 */
export async function signUpThenSignIn({
  email,
  password,
  captchaToken,
  captcha,
  signup,
  signInWithCredentials,
}: {
  email: string;
  password: string;
  /** Token already solved for the signup request; "" when captcha is off. */
  captchaToken: string;
  /** The live widget; null when captcha is not configured. */
  captcha: CaptchaTokenSource | null;
  /** POSTs the signup; resolves to the response. */
  signup: (body: Record<string, string>) => Promise<Response>;
  /** Signs in with the credentials and the fresh token. */
  signInWithCredentials: (body: {
    email: string;
    password: string;
    turnstileToken: string;
    redirect: false;
  }) => Promise<SignInResult>;
}): Promise<{ destination: string; error?: string }> {
  const res = await signup({
    email,
    password,
    ...(captchaToken ? { turnstileToken: captchaToken } : {}),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    return { destination: "", error: body.error ?? "Signup failed" };
  }
  // Auto sign-in. The signup token was consumed by siteverify above, so when
  // captcha is on, ask the live widget for a fresh solve before signing in.
  let signInToken = "";
  if (captcha) {
    try {
      signInToken = await captcha.requestToken();
    } catch {
      // No fresh solve (timeout or the widget is gone). The account exists, so
      // finish at /login, whose widget starts fresh.
      return { destination: "/login" };
    }
  }
  const signInRes = await signInWithCredentials({
    email,
    password,
    turnstileToken: signInToken,
    redirect: false,
  });
  if (signInRes?.error) return { destination: "/login" };
  return { destination: "/portal" };
}

export default function SignupForm({
  oauth,
  turnstileSiteKey,
}: {
  oauth: { google: boolean; github: boolean };
  turnstileSiteKey: string;
}) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [captchaToken, setCaptchaToken] = useState("");
  const captcha = useRef<CaptchaTokenSource>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const captchaRequired = Boolean(turnstileSiteKey);
  const captchaOk = !captchaRequired || Boolean(captchaToken);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!captchaOk) {
      setError("Please complete the captcha.");
      return;
    }
    setBusy(true);
    setError("");
    // A missing widget is a rejected request, never a silent empty token.
    const tokenSource: CaptchaTokenSource = captcha.current ?? {
      requestToken: () => Promise.reject(new Error("captcha widget is not ready")),
    };
    const result = await signUpThenSignIn({
      email,
      password,
      captchaToken: captchaToken ? takeToken() : "",
      captcha: captchaRequired ? tokenSource : null,
      signup: (body) =>
        fetch("/api/auth/signup", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      signInWithCredentials: (body) => signIn("credentials", body),
    });
    if (result.error) {
      setError(result.error);
      setBusy(false);
      return;
    }
    router.push(result.destination);
    if (result.destination === "/portal") router.refresh();
  }

  function takeToken() {
    const t = captchaToken;
    setCaptchaToken("");
    return t;
  }

  return (
    <main style={{ maxWidth: 380, margin: "100px auto", padding: "0 20px" }}>
      <div className="panel" style={{ padding: 28 }}>
        <h1 style={{ marginTop: 0 }}>Create account</h1>
        {(oauth.google || oauth.github) && (
          <div style={{ display: "grid", gap: 8, marginBottom: 16 }}>
            {oauth.google && (
              <button
                className="btn"
                type="button"
                style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 8 }}
                onClick={() => signIn("google", { callbackUrl: "/portal" })}
              >
                <GoogleMark />
                Continue with Google
              </button>
            )}
            {oauth.github && (
              <button
                className="btn"
                type="button"
                style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 8 }}
                onClick={() => signIn("github", { callbackUrl: "/portal" })}
              >
                <GitHubMark />
                Continue with GitHub
              </button>
            )}
            <div className="muted" style={{ textAlign: "center", fontSize: 13 }}>or</div>
          </div>
        )}
        <form onSubmit={submit} style={{ display: "grid", gap: 12 }}>
          <input className="input" type="email" placeholder="Email" name="email" id="signup-email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
          <input className="input" type="password" placeholder="Password (min 8 chars)" name="password" id="signup-password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} />
          <Turnstile
            ref={captcha}
            siteKey={turnstileSiteKey}
            action="signup"
            onToken={setCaptchaToken}
          />
          {error && <div className="error">{error}</div>}
          <button className="btn btn-primary" disabled={busy || !captchaOk} type="submit">{busy ? "Creating…" : "Create account"}</button>
        </form>
        <p className="muted" style={{ marginTop: 16 }}>
          Already registered? <Link href="/login">Log in</Link>
        </p>
      </div>
    </main>
  );
}
