import { App, csrf } from "fresh";
import { mockIssuer } from "./caretsix_issuer.ts";
import { hashPassword } from "better-auth/crypto";
import { withRuntime } from "@/config/runtime.ts";
import type { AuthenticatedUser } from "@/domain/auth/types.ts";
import { handler as start } from "@/routes/login/sso.ts";
import { handler as finish } from "@/routes/auth/callback.ts";
import { handler as login } from "@/routes/login.tsx";
import { handler as logout } from "@/routes/logout.tsx";
import { handler as users } from "@/routes/users/index.tsx";
import { handler as authApi } from "@/routes/api/auth/[...path].ts";
import orgScope from "@/routes/o/[organizationId]/_middleware.ts";
import { CSRF_COOKIE_NAME } from "@/services/csrf_service.ts";
import { requestContextMiddleware } from "@/services/request_context_middleware.ts";
import type { State } from "@/utils.ts";
import { assert, testRuntime } from "./d1_test_helper.ts";

const origin = "http://fakturomat.test";
const csrfToken = "x".repeat(43);

function fixture() {
  const env = testRuntime(), app = new App<State>();
  app.use(csrf());
  app.use(requestContextMiddleware);
  app.get("/login/sso", start.GET);
  app.get("/auth/callback", finish.GET);
  app.post("/logout", logout.POST);
  app.get("/api/auth/:path*", authApi.GET);
  app.post("/api/auth/:path*", authApi.POST);
  app.get(
    "/api/private",
    (ctx) =>
      ctx.state.user
        ? Response.json(ctx.state.user)
        : new Response(null, { status: 401 }),
  );
  app.get("/o/:organizationId/private", orgScope, () => new Response("ok"));
  app.post("/users", async (ctx) => {
    const result = await users.POST(ctx);
    return result instanceof Response
      ? result
      : Response.json(result.data, { status: result.status });
  });
  app.post("/login", async (ctx) => {
    assert(typeof login !== "function" && !!login.POST);
    const result = await login.POST(ctx);
    return result instanceof Response
      ? result
      : Response.json(result.data, { status: result.status });
  });
  const handle = app.handler();
  function request(
    path: string,
    cookie = "",
    fields?: Record<string, string> | URLSearchParams,
  ) {
    const body = fields ? new URLSearchParams(fields) : undefined;
    if (body && !body.has("csrf_token")) body.set("csrf_token", csrfToken);
    return withRuntime(env, () =>
      handle(
        new Request(origin + path, {
          method: fields ? "POST" : "GET",
          headers: {
            cookie: [CSRF_COOKIE_NAME + "=" + csrfToken, cookie].filter(Boolean)
              .join("; "),
            origin,
          },
          body,
        }),
      ));
  }
  return { env, request };
}

function cookie(response: Response, prefix: string) {
  const header = response.headers.getSetCookie().find((s) =>
    s.startsWith(prefix + "=")
  );
  assert(header && header.includes("HttpOnly"), "missing HTTP-only cookie");
  return header.split(";")[0];
}

async function setup() {
  const { env, request } = fixture();
  const { control, send, authorize } = await mockIssuer();
  const original = globalThis.fetch;
  globalThis.fetch = send;
  async function begin(response?: Response) {
    const start = response ?? await request("/login/sso");
    const url = new URL(start.headers.get("location")!);
    return { browser: cookie(start, "fakturomat.sso"), ...authorize(url) };
  }
  async function signIn() {
    const tx = await begin();
    const res = await request(tx.path, tx.browser);
    assert(
      res.status === 303 && res.headers.get("location") === "/dashboard",
      "SSO login failed",
    );
    return cookie(res, "fakturomat.session_token");
  }
  async function currentUser(session: string): Promise<AuthenticatedUser> {
    const response = await request("/api/private", session);
    assert(response.status === 200);
    return await response.json();
  }
  function close() {
    globalThis.fetch = original;
    env.DB.sqlite.close();
  }
  return { env, request, control, begin, signIn, currentUser, close };
}

Deno.test("SSO admins can assign existing organizations to themselves in the same session", async () => {
  const t = await setup();
  try {
    const session = await t.signIn(), db = t.env.DB.sqlite;
    const { id } = await t.currentUser(session);
    const a = crypto.randomUUID(),
      b = crypto.randomUUID(),
      c = crypto.randomUUID();
    for (const org of [a, b, c]) {
      db.prepare(
        "INSERT INTO organizations (id, type, official_name, display_name) VALUES (?, 'SRO', ?, ?)",
      ).run(org, org, org);
    }
    const select = (...ids: string[]) => {
      const form = new URLSearchParams({ action: "assign_self" });
      for (const org of ids) form.append("organization_id", org);
      return form;
    };
    const access = (org: string) => t.request(`/o/${org}/private`, session);
    assert(
      (await t.request("/users", session, {
        action: "assign_self",
        organization_id: a,
        csrf_token: "wrong",
      })).status === 403,
    );
    assert(
      (await t.request("/users", session, select(a, crypto.randomUUID())))
        .status === 422,
    );
    assert((await access(a)).status === 404);
    const saved = await t.request("/users", session, select(a, b));
    assert(
      saved.status === 303 &&
        saved.headers.get("location") === `/o/${a}/dashboard`,
    );
    assert(
      (await access(a)).status === 200 && (await access(b)).status === 200,
    );
    assert((await access(c)).status === 404);
    const role = db.prepare(
      "SELECT role FROM organization_memberships WHERE organization_id = ? AND user_id = ?",
    );
    assert(role.get(a, id)?.role === "MEMBER");
    db.prepare(
      "UPDATE organization_memberships SET role = 'OWNER' WHERE organization_id = ? AND user_id = ?",
    ).run(a, id);
    assert((await t.request("/users", session, select(a, a))).status === 303);
    assert(
      role.get(a, id)?.role === "OWNER" && role.get(b, id)?.role === "MEMBER",
    );
    t.control.role.role = "user";
    assert((await t.request("/users", session, select(c))).status === 403);
    assert(
      (await access(c)).status === 404 && (await access(b)).status === 200,
    );
  } finally {
    t.close();
  }
});

Deno.test("SSO role changes apply to the next HTTP operation, with local organization scope and revocation", async () => {
  const t = await setup();
  try {
    const session = await t.signIn(), db = t.env.DB.sqlite;
    const pair =
      db.prepare("SELECT sso_tokens FROM auth_sessions").get()!.sso_tokens;
    assert(
      typeof pair === "string" && !pair.includes(t.control.access) &&
        !pair.includes(t.control.refresh),
    );
    const nativeSession = await t.request("/api/auth/get-session", session);
    const nativeBody = await nativeSession.text();
    assert(
      nativeSession.status === 200 &&
        nativeBody.includes("person@example.test") &&
        !nativeBody.includes(pair),
    );
    const org = crypto.randomUUID();
    db.prepare(
      "INSERT INTO organizations (id, type, official_name, display_name) VALUES (?, 'SRO', 'Private', 'Private')",
    ).run(org);
    assert((await t.request("/o/" + org + "/private", session)).status === 404);
    const form = {
      email: "new@example.test",
      display_name: "New",
      active: "1",
      password: "example-test-password",
    };
    assert((await t.request("/users", session, form)).status === 303);
    t.control.role.role = "user";
    // Signed claim still says admin, and even a matching local admin flag cannot override the live result.
    db.prepare("UPDATE users SET is_admin = 1 WHERE email = ?").run(
      t.control.properties.email,
    );
    assert(
      (await t.request("/users", session, {
        ...form,
        email: "denied@example.test",
      })).status === 403,
    );
    assert(
      !db.prepare("SELECT id FROM users WHERE email = 'denied@example.test'")
        .get(),
    );
    assert((await t.currentUser(session)).isAdmin === false);
    t.control.status = 403;
    const revoked = await t.request("/api/private", session);
    assert(revoked.status === 403);
    const { error }: { error: string } = await revoked.json();
    assert(error.includes("přístup"));
    t.control.status = 200;
    assert((await t.request("/api/private", session)).status === 401);
  } finally {
    t.close();
  }
});

Deno.test("concurrent 401s rotate once and an SSO outage preserves the same session", async () => {
  const t = await setup();
  try {
    const session = await t.signIn();
    t.control.expireAccess = true;
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => t.request("/api/private", session)),
    );
    assert(
      responses.every((r) => r.status === 200) && t.control.refreshes === 1,
      `HTTP ${
        responses.map((r) => r.status)
      }, refresh count ${t.control.refreshes}`,
    );
    t.control.timeout = true;
    assert((await t.request("/api/private", session)).status === 503);
    t.control.timeout = false;
    t.control.status = 502;
    assert((await t.request("/users", session, {})).status === 503);
    t.control.status = 200;
    t.control.expireAccess = true;
    t.control.refreshStatus = 503;
    assert((await t.request("/api/private", session)).status === 503);
    t.control.refreshStatus = 200;
    t.control.keyStatus = 503;
    assert((await t.request("/api/private", session)).status === 503);
    t.control.keyStatus = 200;
    assert((await t.request("/api/private", session)).status === 200);
    t.control.status = 401;
    const before = t.control.refreshes;
    assert((await t.request("/api/private", session)).status === 401);
    assert(t.control.refreshes === before + 1);
    t.control.status = 200;
    assert((await t.request("/api/private", session)).status === 401);
  } finally {
    t.close();
  }
});

Deno.test("login retries a role 401 and the session rejects a rotated token for another subject", async () => {
  const t = await setup();
  try {
    t.control.expireAccess = true;
    const session = await t.signIn();
    assert(t.control.refreshes === 1 && t.control.roleChecks === 2);
    t.control.properties.id = "different-subject";
    t.control.expireAccess = true;
    assert((await t.request("/api/private", session)).status === 403);
    assert((await t.request("/api/private", session)).status === 401);
  } finally {
    t.close();
  }
});

Deno.test("invalid role responses deny login and protected calls; blocked accounts cannot continue", async () => {
  const t = await setup();
  try {
    const expected = { ...t.control.role };
    for (
      const change of [{ id: "other" }, { clientID: "other" }, {
        role: "owner",
      }, {}]
    ) {
      Object.assign(t.control.role, expected);
      t.control.malformedRole = false;
      const session = await t.signIn();
      Object.assign(t.control.role, change);
      t.control.malformedRole = Object.keys(change).length === 0;
      assert((await t.request("/api/private", session)).status === 403);
      const tx = await t.begin();
      assert((await t.request(tx.path, tx.browser)).status === 403);
    }
    t.control.malformedRole = false;
    const session = await t.signIn();
    t.env.DB.sqlite.exec("UPDATE users SET is_active = 0");
    assert((await t.request("/api/private", session)).status === 401);
    const tx = await t.begin();
    assert((await t.request(tx.path, tx.browser)).status === 403);
  } finally {
    t.close();
  }
});

Deno.test("PKCE callbacks require browser, state, an unexpired transaction and verified user token", async () => {
  const t = await setup();
  try {
    let tx = await t.begin();
    assert((await t.request(tx.path)).status === 400);
    assert(
      (await t.request(tx.path.replace(tx.state, "wrong"), tx.browser))
        .status === 400,
    );
    assert(t.control.exchanges === 0);
    const denied = await t.request(
      "/auth/callback?error=access_denied&state=" + tx.state,
      tx.browser,
    );
    assert(denied.status === 403 && (await denied.text()).includes("zrušeno"));
    assert((await t.request(tx.path, tx.browser)).status === 400);
    tx = await t.begin();
    t.env.DB.sqlite.exec("UPDATE sso_login_transactions SET expires_at = 0");
    assert((await t.request(tx.path, tx.browser)).status === 400);
    tx = await t.begin();
    assert((await t.request(tx.path, tx.browser)).status === 303);
    assert((await t.request(tx.path, tx.browser)).status === 400);
    for (
      const claims of [
        { aud: "other" },
        { aud: ["fakturomat"] },
        { iss: "https://other.test" },
        { exp: 0 },
        { exp: undefined },
        { type: "service" },
        { mode: "refresh" },
      ]
    ) {
      t.control.claims = claims;
      tx = await t.begin();
      assert((await t.request(tx.path, tx.browser)).status >= 400);
    }
    t.control.claims = {};
    t.control.badSignature = true;
    tx = await t.begin();
    assert((await t.request(tx.path, tx.browser)).status === 403);
  } finally {
    t.close();
  }
});

Deno.test("email collision requires password proof; linked identity and password retain independent roles", async () => {
  const t = await setup();
  try {
    const db = t.env.DB.sqlite,
      id = crypto.randomUUID(),
      email = t.control.properties.email,
      password = "example-test-password";
    db.prepare("INSERT INTO users (id,email,display_name) VALUES (?,?,?)").run(
      id,
      email,
      "Local",
    );
    db.prepare(
      "INSERT INTO auth_accounts (id,account_id,provider_id,user_id,password) VALUES (?,?,'credential',?,?)",
    )
      .run(crypto.randomUUID(), id, id, await hashPassword(password));
    const localLogin = await t.request("/login", "", { email, password });
    const localSession = cookie(localLogin, "fakturomat.session_token");
    assert(localLogin.headers.get("location") === "/dashboard");
    const tx = await t.begin();
    assert(
      (await t.request(tx.path, tx.browser)).headers.get("location") ===
        "/login?sso=link",
    );
    assert(!db.prepare("SELECT user_id FROM sso_identities").get());
    assert(
      (await t.request("/login?sso=link", "", { email, password: "incorrect" }))
        .status === 401,
    );
    const proof = await t.request("/login?sso=link", "", { email, password });
    const linking = await t.begin(proof);
    const response = await t.request(linking.path, linking.browser);
    const sso = cookie(response, "fakturomat.session_token");
    assert((await t.currentUser(sso)).isAdmin);
    const checks = t.control.roleChecks;
    const local = await t.currentUser(localSession);
    assert(
      local.id === id && !local.isAdmin && t.control.roleChecks === checks,
    );
    t.control.properties.email = "renamed@example.test";
    const next = await t.signIn();
    assert((await t.currentUser(next)).id === id);
    t.control.timeout = true;
    assert((await t.request("/logout", next, {})).status === 303);
    assert((await t.request("/api/private", next)).status === 401);
    assert((await t.request("/api/private", localSession)).status === 200);
  } finally {
    t.close();
  }
});
