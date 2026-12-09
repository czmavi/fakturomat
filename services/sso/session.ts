import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { serializeSignedCookie } from "better-call";
import { getBetterAuthSecret } from "@/config/env.ts";
import { runtime } from "@/config/runtime.ts";
import { getDb } from "@/database/client.ts";
import type { TransactionSql } from "@/database/d1.ts";
import { getAuth } from "@/services/better_auth.ts";
import {
  currentRole,
  type Identity,
  identity,
  issuer,
  refreshPair,
  type Role,
  SsoError,
  ssoFailure,
  tokenPair,
  type Tokens,
} from "./provider.ts";

function tokenKey(sessionId: string) {
  return `${getBetterAuthSecret()}:caretsix:session:${sessionId}`;
}

async function protect(tokens: Tokens, sessionId: string) {
  return await symmetricEncrypt({
    key: tokenKey(sessionId),
    data: JSON.stringify(tokens),
  });
}

async function localUser(
  tx: TransactionSql,
  subject: Identity,
  proof: string | null,
) {
  const [linked] = await tx<{ id: string; is_active: boolean }[]>`
    SELECT u.id, u.is_active FROM sso_identities i JOIN users u ON u.id = i.user_id
    WHERE i.issuer = ${issuer} AND i.subject = ${subject.id}`;
  if (linked) {
    if (!linked.is_active || (proof !== null && proof !== linked.id)) {
      throw new SsoError("forbidden");
    }
    return linked.id;
  }
  const email = subject.email.toLowerCase();
  const [existing] = await tx<{ id: string; is_active: boolean }[]>`
    SELECT id, is_active FROM users WHERE email = ${email}`;
  if (existing && !proof) throw new SsoError("link");
  if (proof && (proof !== existing?.id || !existing.is_active)) {
    throw new SsoError("forbidden");
  }
  const userId = existing?.id ?? crypto.randomUUID();
  if (existing) {
    const other =
      await tx`SELECT subject FROM sso_identities WHERE issuer = ${issuer} AND user_id = ${userId}`;
    if (other.length) throw new SsoError("forbidden");
  } else {
    tx.queue(
      tx`INSERT INTO users (id, email, display_name) VALUES (${userId}, ${email}, ${subject.email})`,
    );
  }
  tx.queue(
    tx`INSERT INTO sso_identities (issuer, subject, user_id) VALUES (${issuer}, ${subject.id}, ${userId})`,
  );
  return userId;
}

export async function createSsoSession(
  subject: Identity,
  tokens: Tokens,
  proof: string | null,
) {
  const auth = await getAuth().$context;
  const id = crypto.randomUUID();
  const token = crypto.getRandomValues(new Uint8Array(32)).toHex();
  const encrypted = await protect(tokens, id);
  const expires = new Date(Date.now() + auth.sessionConfig.expiresIn * 1000)
    .toISOString();
  const cookie = auth.authCookies.sessionToken;
  const signed = await serializeSignedCookie(
    cookie.name,
    token,
    auth.secret,
    cookie.attributes,
  );
  // Commit the source, credentials and Better Auth session together, including first-time linking.
  await getDb().begin(async (tx) => {
    const userId = await localUser(tx, subject, proof);
    tx.queue(
      tx`INSERT INTO auth_sessions (id, token, user_id, expires_at, sso_subject, sso_tokens, sso_verified)
      VALUES (${id}, ${token}, ${userId}, ${expires}, ${subject.id}, ${encrypted}, 1)`,
    );
  });
  return signed;
}

export interface SessionTokens {
  id: string;
  sso_subject: string;
  sso_tokens: string;
  sso_verified: number;
}

async function readTokens(row: SessionTokens) {
  return tokenPair(
    JSON.parse(
      await symmetricDecrypt({ key: tokenKey(row.id), data: row.sso_tokens }),
    ),
  );
}

// A fenced D1 lease coordinates rotation even across simultaneous Worker isolates.
async function rotate(
  row: SessionTokens,
  tokens: Tokens,
): Promise<SessionTokens> {
  const db = runtime().DB;
  const now = Date.now(), lease = now + 15000;
  const claim = await db.prepare(`UPDATE auth_sessions SET sso_refresh_until = ?
    WHERE id = ? AND sso_tokens = ? AND sso_refresh_until <= ? RETURNING id`)
    .bind(lease, row.id, row.sso_tokens, now).first();
  if (claim) {
    try {
      const next = await protect(await refreshPair(tokens), row.id);
      const saved = await db.prepare(
        `UPDATE auth_sessions SET sso_tokens = ?, sso_verified = 0, sso_refresh_until = 0
        WHERE id = ? AND sso_tokens = ? AND sso_refresh_until = ? RETURNING id`,
      )
        .bind(next, row.id, row.sso_tokens, lease).first();
      if (saved) {
        return { ...row, sso_tokens: next, sso_verified: 0 };
      }
    } catch (error) {
      // Retain a failed grant's lease until sessionRole revokes that token generation.
      if (ssoFailure(error).reason === "unavailable") {
        await db.prepare(
          "UPDATE auth_sessions SET sso_refresh_until = 0 WHERE id = ? AND sso_refresh_until = ?",
        )
          .bind(row.id, lease).run();
      }
      throw error;
    }
  }

  let delay = 50;
  do {
    const latest = await db.prepare(
      `SELECT id, sso_tokens, sso_subject, sso_verified, sso_refresh_until
      FROM auth_sessions WHERE id = ?`,
    ).bind(row.id).first<SessionTokens & { sso_refresh_until: number }>();
    if (!latest) throw new SsoError("expired");
    if (latest.sso_tokens !== row.sso_tokens) return latest;
    if (latest.sso_refresh_until <= Date.now()) break;
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, 400);
  } while (Date.now() < now + 7000);
  throw new SsoError("unavailable");
}

export async function sessionRole(initial: SessionTokens): Promise<Role> {
  let row = initial;
  try {
    let tokens = await readTokens(row);
    let role: Role;
    try {
      role = await currentRole(tokens.access, row.sso_subject);
    } catch (error) {
      if (!(error instanceof SsoError && error.reason === "expired")) {
        throw error;
      }
      row = await rotate(row, tokens);
      tokens = await readTokens(row);
      role = await currentRole(tokens.access, row.sso_subject);
    }
    // Rotated tokens are saved before verification so a temporary JWKS outage
    // can be retried with the new refresh token. Never authorize a pending pair.
    if (!row.sso_verified) {
      if ((await identity(tokens.access)).id !== row.sso_subject) {
        throw new SsoError("invalid");
      }
      await runtime().DB.prepare(
        "UPDATE auth_sessions SET sso_verified = 1 WHERE id = ? AND sso_tokens = ?",
      )
        .bind(row.id, row.sso_tokens).run();
    }
    return role;
  } catch (error) {
    const failure = ssoFailure(error);
    if (failure.reason === "forbidden") {
      await runtime().DB.prepare("DELETE FROM auth_sessions WHERE id = ?").bind(
        row.id,
      ).run();
    } else if (failure.reason !== "unavailable") {
      // A stale 401 must never delete a session that already rotated successfully.
      await runtime().DB.prepare(
        "DELETE FROM auth_sessions WHERE id = ? AND sso_tokens = ?",
      )
        .bind(row.id, row.sso_tokens).run();
    }
    throw failure;
  }
}
