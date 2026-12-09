import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { getAppEnvironment, getBetterAuthSecret } from "@/config/env.ts";
import { runtime } from "@/config/runtime.ts";
import { createCookie, getCookie } from "@/services/cookie_service.ts";
import {
  callback,
  currentRole,
  identity,
  refreshPair,
  ssoClient,
  SsoError,
  ssoFailure,
  tokenPair,
} from "./provider.ts";
import { createSsoSession } from "./session.ts";

const lifetime = 300;
function cookieName() {
  return (getAppEnvironment() === "production" ? "__Host-" : "") +
    "fakturomat.sso";
}
function browserCookie(value: string, maxAge: number) {
  return createCookie(cookieName(), value, { httpOnly: true, maxAge });
}

export async function startSso(linkUserId: string | null = null) {
  const { challenge, url } = await ssoClient().authorize(callback, "code", {
    pkce: true,
  });
  if (!challenge.verifier) throw new SsoError("invalid");
  const browserId = crypto.randomUUID();
  const verifier = await symmetricEncrypt({
    key: getBetterAuthSecret(),
    data: challenge.verifier,
  });
  const now = Date.now(), db = runtime().DB;
  await db.batch([
    db.prepare("DELETE FROM sso_login_transactions WHERE expires_at <= ?").bind(
      now,
    ),
    db.prepare(
      `INSERT INTO sso_login_transactions (browser_id, state, verifier, expires_at, link_user_id)
      VALUES (?, ?, ?, ?, ?)`,
    ).bind(
      browserId,
      challenge.state,
      verifier,
      now + lifetime * 1000,
      linkUserId,
    ),
  ]);
  return new Response(null, {
    status: 303,
    headers: {
      location: url,
      "set-cookie": browserCookie(browserId, lifetime),
    },
  });
}

export async function finishSso(request: Request) {
  const url = new URL(request.url);
  let response: Response;
  try {
    const browser = getCookie(request.headers, cookieName());
    const state = url.searchParams.get("state");
    if (!browser || !state || url.searchParams.getAll("state").length !== 1) {
      throw new SsoError("callback");
    }
    const tx = await runtime().DB.prepare(`DELETE FROM sso_login_transactions
      WHERE browser_id = ? AND state = ? AND expires_at > ? RETURNING verifier, link_user_id`)
      .bind(browser, state, Date.now()).first<
      { verifier: string; link_user_id: string | null }
    >();
    if (!tx) throw new SsoError("callback");
    if (url.searchParams.has("error")) {
      throw new SsoError(
        url.searchParams.get("error") === "access_denied"
          ? "cancelled"
          : "callback",
      );
    }
    const code = url.searchParams.get("code");
    if (!code || url.searchParams.getAll("code").length !== 1) {
      throw new SsoError("callback");
    }
    const verifier = await symmetricDecrypt({
      key: getBetterAuthSecret(),
      data: tx.verifier,
    });
    const exchanged = await ssoClient().exchange(code, callback, verifier);
    if (exchanged.err) throw new SsoError("callback");
    let tokens = tokenPair(exchanged.tokens);
    const subject = await identity(tokens.access);
    try {
      await currentRole(tokens.access, subject.id);
    } catch (error) {
      if (!(error instanceof SsoError && error.reason === "expired")) {
        throw error;
      }
      tokens = await refreshPair(tokens);
      if ((await identity(tokens.access)).id !== subject.id) {
        throw new SsoError("invalid");
      }
      await currentRole(tokens.access, subject.id);
    }
    const cookie = await createSsoSession(subject, tokens, tx.link_user_id);
    response = new Response(null, {
      status: 303,
      headers: { location: "/dashboard", "set-cookie": cookie },
    });
  } catch (error) {
    response = ssoFailure(error).response(url.pathname);
  }
  response.headers.append("Set-Cookie", browserCookie("", 0));
  return response;
}
