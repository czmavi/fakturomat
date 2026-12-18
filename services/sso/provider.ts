import { createClient } from "@openauthjs/openauth/client";
import { decodeJwt } from "jose";
import { z } from "zod";

export const issuer = "https://sso.caretsix.com";
export const clientID = "fakturomat";
export const callback = "https://fakturomat.caretsix.com/auth/callback";

const subjects = {
  user: z.object({ id: z.string().min(1), email: z.email().max(254) }),
};
export type Identity = z.infer<typeof subjects.user>;
export type Role = "admin" | "user";
export interface Tokens {
  access: string;
  refresh: string;
}

const messages = {
  callback: [
    400,
    "Přihlášení vypršelo nebo se nepodařilo ověřit jeho návrat. Spusťte ho znovu.",
  ],
  cancelled: [403, "Přihlášení přes CaretSix SSO bylo zrušeno."],
  expired: [
    401,
    "Platnost přihlášení přes CaretSix SSO vypršela. Přihlaste se znovu.",
  ],
  forbidden: [403, "K této aplikaci již nemáte přístup."],
  invalid: [
    403,
    "Identitu nebo oprávnění z CaretSix SSO se nepodařilo ověřit.",
  ],
  unavailable: [
    503,
    "CaretSix SSO je dočasně nedostupné. Zkuste požadavek za chvíli zopakovat.",
  ],
  link: [
    409,
    "Tento e-mail už používá místní účet. Pro propojení ověřte jeho heslo.",
  ],
} as const;

export class SsoError extends Error {
  constructor(readonly reason: keyof typeof messages) {
    super(messages[reason][1]);
  }

  response(path: string) {
    if (this.reason === "link") {
      return new Response(null, {
        status: 303,
        headers: { location: "/login?sso=link" },
      });
    }
    const init = { status: messages[this.reason][0], headers: new Headers() };
    if (this.reason === "unavailable") init.headers.set("Retry-After", "3");
    if (path.startsWith("/api/")) {
      return Response.json({ error: this.message }, init);
    }
    init.headers.set("Content-Type", "text/html; charset=utf-8");
    // All displayed text is fixed locally, including for OAuth errors.
    return new Response(
      `<!doctype html><html lang="cs"><meta charset="utf-8"><title>Přihlášení · Fakturomat</title><main><h1>Přihlášení přes SSO</h1><p>${this.message}</p><a href="/login">Zpět na přihlášení</a></main></html>`,
      init,
    );
  }
}

async function issuerFetch(input: RequestInfo | URL, init?: RequestInit) {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== issuer) throw new SsoError("invalid");
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    // Network exceptions can contain request details.
    throw new SsoError("unavailable");
  }
  if (response.status >= 500 || [408, 429].includes(response.status)) {
    throw new SsoError("unavailable");
  }
  if (response.status >= 300 && response.status < 400) {
    throw new SsoError("invalid");
  }
  return response;
}

export function ssoClient() {
  return createClient({ issuer, clientID, fetch: issuerFetch });
}

export function tokenPair(value: Tokens | undefined): Tokens {
  if (
    typeof value?.access !== "string" || !value.access ||
    typeof value.refresh !== "string" || !value.refresh
  ) throw new SsoError("invalid");
  return { access: value.access, refresh: value.refresh };
}

export async function refreshPair(tokens: Tokens): Promise<Tokens> {
  const response = await issuerFetch(issuer + "/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientID,
      refresh_token: tokens.refresh,
    }),
  });
  if (response.status === 403) throw new SsoError("forbidden");
  if (!response.ok) throw new SsoError("expired");
  const pair: { access_token: string; refresh_token: string } = await response
    .json();
  return tokenPair({
    access: pair?.access_token,
    refresh: pair?.refresh_token,
  });
}

// OpenAuth verifies the signature, issuer, mode and any exp present. Require exp as well.
export async function identity(access: string): Promise<Identity> {
  const verified = await ssoClient().verify(subjects, access);
  if (
    verified.err || verified.aud !== clientID ||
    verified.subject.type !== "user"
  ) {
    throw new SsoError("invalid");
  }
  requireExpiration(access);
  return verified.subject.properties;
}

function requireExpiration(access: string) {
  let exp: number | undefined;
  try {
    exp = decodeJwt(access).exp;
  } catch {
    throw new SsoError("invalid");
  }
  if (typeof exp !== "number" || !Number.isFinite(exp)) {
    throw new SsoError("invalid");
  }
  if (exp <= Date.now() / 1000) throw new SsoError("expired");
}

export async function currentRole(
  access: string,
  subject: string,
): Promise<Role> {
  const response = await issuerFetch(issuer + "/api/me/role", {
    headers: { Authorization: "Bearer " + access, Accept: "application/json" },
  });
  if (response.status === 401) throw new SsoError("expired");
  if (response.status === 403) throw new SsoError("forbidden");
  if (response.status !== 200) throw new SsoError("invalid");
  const result: Record<string, unknown> = await response.json();
  if (
    result?.id !== subject || result?.clientID !== clientID ||
    (result.role !== "user" && result.role !== "admin")
  ) throw new SsoError("invalid");
  requireExpiration(access);
  return result.role;
}

// Keep timeouts while reading the body distinguishable from malformed JSON.
export function ssoFailure(error: unknown): SsoError {
  if (error instanceof SsoError) return error;
  if (error instanceof SyntaxError) return new SsoError("invalid");
  return new SsoError("unavailable");
}
