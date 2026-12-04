import { Suspense } from "react";
import LoginForm from "./login-form";

// Rendered per request. The SSO buttons depend on runtime secrets, and a
// prerendered copy is served with a year-long `s-maxage`, so a page cached
// under one set of keys outlives any rotation. A few extra renders of a login
// form cost nothing next to a form whose sitekey no longer matches its secret.
export const dynamic = "force-dynamic";

export default function LoginPage() {
  const oauth = {
    google: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
    github: Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET),
  };
  return (
    <Suspense fallback={<main style={{ maxWidth: 380, margin: "100px auto", padding: "0 20px" }}><div className="panel" style={{ padding: 28 }}>Loading…</div></main>}>
      <LoginForm
        oauth={oauth}
        turnstileSiteKey={process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? ""}
      />
    </Suspense>
  );
}
