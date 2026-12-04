import { Suspense } from "react";
import SignupForm from "./signup-form";

// Same reason as /login: the SSO buttons read runtime secrets, and a
// prerendered copy is cached rather than re-rendered.
export const dynamic = "force-dynamic";

export default function SignupPage() {
  const oauth = {
    google: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
    github: Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET),
  };
  return (
    <Suspense fallback={<main style={{ maxWidth: 380, margin: "100px auto", padding: "0 20px" }}><div className="panel" style={{ padding: 28 }}>Loading…</div></main>}>
      <SignupForm
        oauth={oauth}
        turnstileSiteKey={process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? ""}
      />
    </Suspense>
  );
}
