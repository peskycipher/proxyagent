import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { podControl } from "@/lib/pod/control";
import { getDb } from "@/lib/db";

/**
 * Auth guard for API route handlers: returns the signed-in local user, or
 * null for anonymous callers (respond with `unauthorized()`).
 */
export async function requireUser(): Promise<{ id: string; email?: string | null } | null> {
  const session = await auth();
  const id = session?.user?.id;
  if (id) {
    // Any authenticated request is user activity: the pod/idle-stop controller
    // only stops the model instance once ALL sessions have been signed out for
    // longer than POD_IDLE_TIMEOUT_SECONDS. Last user activity → stop is the
    // 15-min sliding logout plus POD_IDLE_TIMEOUT_SECONDS. Best-effort —
    // podControl swallows every error and degrades to a no-op, so this never
    // blocks the request.
    void podControl().touchActivity();
  }
  return id ? { id, email: session.user.email } : null;
}

/** The 401 response route handlers return when `requireUser()` yields null. */
export function unauthorized(): Response {
  return NextResponse.json({ error: "unauthorized" }, { status: 401 });
}

/**
 * Admin guard: the signed-in user when their account_type is 'admin', else
 * null (respond with `forbidden()`). Reads the type from the DB rather than
 * the session — the role must take effect without a re-login.
 */
export async function requireAdmin(): Promise<{ id: string } | null> {
  const user = await requireUser();
  if (!user) return null;
  const row = await (await getDb()).get<{ account_type: string }>(
    "SELECT account_type FROM users WHERE id = ?",
    user.id,
  );
  return row?.account_type === "admin" ? { id: user.id } : null;
}

/** The 403 response for a signed-in user who is not an admin. */
export function forbidden(): Response {
  return NextResponse.json({ error: "admin only" }, { status: 403 });
}
