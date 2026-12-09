import { runtime } from "@/config/runtime.ts";
import type { AuthenticatedUser } from "@/domain/auth/types.ts";
import { getAuth } from "@/services/better_auth.ts";
import { sessionRole } from "@/services/sso/session.ts";

export async function loadAuthState(request: Request): Promise<{
  user: AuthenticatedUser | null;
}> {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (session === null) return { user: null };
  const row = await runtime().DB.prepare(
    `SELECT u.is_active, u.is_admin, s.id, s.sso_subject, s.sso_tokens, s.sso_verified
     FROM users u JOIN auth_sessions s ON s.user_id = u.id WHERE s.id = ? AND u.id = ?`,
  ).bind(session.session.id, session.user.id).first<{
    is_active: number;
    is_admin: number;
    id: string;
    sso_subject: string | null;
    sso_tokens: string;
    sso_verified: number;
  }>();
  if (row?.is_active !== 1) {
    await runtime().DB.prepare("DELETE FROM auth_sessions WHERE id = ?").bind(
      session.session.id,
    ).run();
    return { user: null };
  }

  let isAdmin = row.is_admin === 1;
  if (row.sso_subject !== null) {
    // The public password form remains usable during an SSO outage.
    if (new URL(request.url).pathname === "/login") return { user: null };
    isAdmin =
      await sessionRole({ ...row, sso_subject: row.sso_subject }) === "admin";
  }
  return {
    user: {
      authMethod: row.sso_subject === null ? "password" : "sso",
      isAdmin,
      id: session.user.id,
      email: session.user.email,
      displayName: session.user.name,
    },
  };
}
