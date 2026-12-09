import { define } from "@/utils.ts";
import { getAppEnvironment } from "@/config/env.ts";
import { SsoError } from "@/services/sso/provider.ts";
import { loadAuthState } from "@/services/auth_service.ts";
import {
  createCsrfCookie,
  CSRF_COOKIE_NAME,
  getOrCreateCsrfToken,
} from "@/services/csrf_service.ts";
import {
  applySecurityHeaders,
  requestContentLengthIsTooLarge,
} from "@/services/security_headers.ts";

export const requestContextMiddleware = define.middleware(async (ctx) => {
  // Monitoring must not load sessions, write auth state or create cookies.
  if (ctx.req.method === "GET" && ctx.url.pathname === "/health") {
    return applySecurityHeaders(await ctx.next(), ctx.url, getAppEnvironment());
  }
  if (requestContentLengthIsTooLarge(ctx.req)) {
    return applySecurityHeaders(
      new Response("Požadavek je příliš velký.", { status: 413 }),
      ctx.url,
      getAppEnvironment(),
    );
  }
  const csrfState = getOrCreateCsrfToken(ctx.req);
  const publicAuth = [
    "/login/sso",
    "/auth/callback",
    "/logout",
    "/api/auth/sign-out",
    "/api/auth/sign-in/email",
  ];
  try {
    ctx.state.user = publicAuth.includes(ctx.url.pathname)
      ? null
      : (await loadAuthState(ctx.req)).user;
  } catch (error) {
    if (!(error instanceof SsoError)) throw error;
    return applySecurityHeaders(
      error.response(ctx.url.pathname),
      ctx.url,
      getAppEnvironment(),
    );
  }
  ctx.state.csrfToken = csrfState.token;
  ctx.state.organizations = [];
  ctx.state.currentOrganization = null;

  const response = await ctx.next();
  applySecurityHeaders(response, ctx.url, getAppEnvironment());

  if (csrfState.created) {
    response.headers.append(
      "Set-Cookie",
      createCsrfCookie(CSRF_COOKIE_NAME, csrfState.token),
    );
  }

  return response;
});
