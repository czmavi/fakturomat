import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";
import { assert } from "./d1_test_helper.ts";

const issuer = "https://sso.caretsix.com";
const callback = "https://fakturomat.caretsix.com/auth/callback";

export async function mockIssuer() {
  const keys = await generateKeyPair("ES256");
  const jwk = await exportJWK(keys.publicKey);
  const codes = new Map<string, string>();
  const control = {
    role: { id: "sso-id", clientID: "fakturomat", role: "admin" },
    properties: { id: "sso-id", email: "person@example.test", role: "admin" },
    claims: {} as JWTPayload,
    expireAccess: false,
    badSignature: false,
    malformedRole: false,
    timeout: false,
    status: 200,
    refreshStatus: 200,
    keyStatus: 200,
    exchanges: 0,
    refreshes: 0,
    roleChecks: 0,
    access: "",
    refresh: "",
  };
  async function tokens() {
    const jwt = new SignJWT({
      mode: "access",
      type: "user",
      properties: control.properties,
      iss: issuer,
      aud: "fakturomat",
      exp: Math.floor(Date.now() / 1000) + 3600,
      jti: crypto.randomUUID(),
      ...control.claims,
    }).setProtectedHeader({ alg: "ES256", kid: "test" });
    control.access = await jwt.sign(
      control.badSignature
        ? (await generateKeyPair("ES256")).privateKey
        : keys.privateKey,
    );
    control.refresh = crypto.randomUUID();
    return Response.json({
      access_token: control.access,
      refresh_token: control.refresh,
      expires_in: 3600,
    });
  }
  const send: typeof fetch = async (input, init) => {
    const req = new Request(input, init), url = new URL(req.url);
    assert(url.origin === issuer, "unexpected outbound request");
    switch (url.pathname) {
      case "/.well-known/oauth-authorization-server":
        return Response.json({ jwks_uri: issuer + "/jwks" });
      case "/jwks":
        return Response.json({ keys: [{ ...jwk, kid: "test" }] }, {
          status: control.keyStatus,
        });
      case "/token": {
        const form = await req.formData();
        assert(req.method === "POST" && form.get("client_id") === "fakturomat");
        assert(!form.has("client_secret") && !req.headers.has("authorization"));
        if (form.get("grant_type") === "authorization_code") {
          control.exchanges++;
          const code = String(form.get("code")),
            verifier = String(form.get("code_verifier"));
          assert(form.get("redirect_uri") === callback);
          const hash = new Uint8Array(
            await crypto.subtle.digest(
              "SHA-256",
              new TextEncoder().encode(verifier),
            ),
          );
          if (
            codes.get(code) !==
              hash.toBase64({ alphabet: "base64url", omitPadding: true })
          ) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          codes.delete(code);
        } else {
          assert(form.get("grant_type") === "refresh_token");
          control.refreshes++;
          assert(form.get("refresh_token") === control.refresh);
          await new Promise((resolve) => setTimeout(resolve, 20));
          if (control.refreshStatus !== 200) {
            return Response.json({ error: "invalid_grant" }, {
              status: control.refreshStatus,
            });
          }
          control.expireAccess = false;
        }
        return await tokens();
      }
      case "/api/me/role":
        control.roleChecks++;
        assert(req.method === "GET");
        if (control.timeout) {
          throw new DOMException("issuer timeout", "TimeoutError");
        }
        if (
          control.expireAccess ||
          req.headers.get("authorization") !== "Bearer " + control.access
        ) {
          return new Response(null, { status: 401 });
        }
        if (control.malformedRole) return new Response("invalid json");
        return Response.json(control.role, { status: control.status });
      default:
        throw new Error("unexpected issuer endpoint");
    }
  };
  function authorize(url: URL) {
    assert(url.origin === issuer && url.pathname === "/authorize");
    assert(url.searchParams.get("client_id") === "fakturomat");
    assert(url.searchParams.get("redirect_uri") === callback);
    assert(url.searchParams.get("code_challenge_method") === "S256");
    assert(url.searchParams.get("response_type") === "code");
    const code = crypto.randomUUID(), state = url.searchParams.get("state")!;
    codes.set(code, url.searchParams.get("code_challenge")!);
    return {
      code,
      state,
      path: "/auth/callback?" + new URLSearchParams({ code, state }),
    };
  }
  return { control, send, authorize };
}
