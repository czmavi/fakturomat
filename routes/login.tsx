import { page } from "fresh";
import { Head } from "fresh/runtime";
import { define } from "@/utils.ts";
import { getBetterAuthUrl } from "@/config/env.ts";
import { runtime } from "@/config/runtime.ts";
import { startSso } from "@/services/sso/login.ts";
import { getAuth } from "@/services/better_auth.ts";
import { isValidCsrfToken } from "@/services/csrf_service.ts";

interface LoginData {
  link: boolean;
  error: string | null;
  email: string;
}

export const handler = define.handlers<LoginData>({
  GET(ctx) {
    const link = ctx.url.searchParams.get("sso") === "link";
    if (!link && ctx.state.user !== null) return ctx.redirect("/dashboard");
    return page({ link, error: null, email: "" });
  },
  async POST(ctx) {
    const link = ctx.url.searchParams.get("sso") === "link";
    if (!link && ctx.state.user !== null) return ctx.redirect("/dashboard");

    const form = await ctx.req.formData();
    if (!isValidCsrfToken(ctx.state.csrfToken, form.get("csrf_token"))) {
      return page({
        link,
        error: "Platnost formuláře vypršela. Zkuste to znovu.",
        email: "",
      }, {
        status: 403,
      });
    }

    const email = String(form.get("email") ?? "").trim();
    const password = String(form.get("password") ?? "");
    const headers = new Headers(ctx.req.headers);
    headers.set("Content-Type", "application/json");
    headers.delete("Content-Length");
    const authResponse = await getAuth().handler(
      new Request(getBetterAuthUrl() + "/api/auth/sign-in/email", {
        method: "POST",
        headers,
        body: JSON.stringify({ email, password, rememberMe: true }),
      }),
    );
    if (!authResponse.ok) {
      const limited = authResponse.status === 429;
      return page({
        link,
        error: limited
          ? "Příliš mnoho pokusů. Zkuste to za chvíli."
          : "Neplatný e-mail nebo heslo.",
        email,
      }, {
        status: limited ? 429 : 401,
      });
    }

    if (link) {
      // Consume the password proof without giving the browser a second session.
      const { token, user }: { token: string; user: { id: string } } =
        await authResponse.json();
      const proof = await runtime().DB.prepare(
        "DELETE FROM auth_sessions WHERE token = ? AND user_id = ? AND sso_subject IS NULL RETURNING user_id",
      ).bind(token, user.id).first<{ user_id: string }>();
      if (!proof) {
        return new Response("Propojení účtu se nezdařilo.", { status: 403 });
      }
      return await startSso(proof.user_id);
    }
    const response = ctx.redirect("/dashboard", 303);
    for (const cookie of authResponse.headers.getSetCookie()) {
      response.headers.append("Set-Cookie", cookie);
    }
    return response;
  },
});

export default define.page<typeof handler>(({ data, state }) => (
  <main class="min-h-screen bg-[#f3f5f2] px-5 py-12 sm:py-20">
    <Head>
      <title>Přihlášení · Fakturomat</title>
    </Head>
    <section class="mx-auto max-w-md rounded-3xl border border-[#dce2dc] bg-white p-8 shadow-[0_24px_70px_rgba(28,50,37,0.08)] sm:p-10">
      <div class="mb-9 flex items-center gap-3">
        <div class="grid size-11 place-items-center rounded-2xl bg-[#183e2a] text-lg font-bold text-white">
          F
        </div>
        <div>
          <p class="font-semibold tracking-tight text-[#183e2a]">Fakturomat</p>
          <p class="text-sm text-[#738078]">Interní fakturace</p>
        </div>
      </div>
      <h1 class="text-3xl font-semibold tracking-tight text-[#18211c]">
        Vítejte zpět
      </h1>
      <p class="mt-2 text-sm leading-6 text-[#667169]">
        {data.link
          ? "Tento e-mail už používá místní účet. Zadejte jeho heslo a poté znovu potvrďte stejnou identitu v CaretSix SSO."
          : "Přihlaste se ke svým subjektům a dokladům."}
      </p>

      {data.error && (
        <div
          role="alert"
          class="mt-6 rounded-xl border border-[#efc7c1] bg-[#fff5f3] px-4 py-3 text-sm text-[#962f25]"
        >
          {data.error}
        </div>
      )}

      <form method="post" class="mt-7 space-y-5">
        <input type="hidden" name="csrf_token" value={state.csrfToken} />
        <label class="block">
          <span class="mb-2 block text-sm font-medium text-[#303a33]">
            E-mail
          </span>
          <input
            class="w-full rounded-xl border border-[#cad2cb] bg-white px-4 py-3 outline-none transition focus:border-[#277a4c] focus:ring-3 focus:ring-[#d7eee0]"
            type="email"
            name="email"
            value={data.email}
            autocomplete="email"
            maxlength={254}
            required
            autofocus
          />
        </label>
        <label class="block">
          <span class="mb-2 block text-sm font-medium text-[#303a33]">
            Heslo
          </span>
          <input
            class="w-full rounded-xl border border-[#cad2cb] bg-white px-4 py-3 outline-none transition focus:border-[#277a4c] focus:ring-3 focus:ring-[#d7eee0]"
            type="password"
            name="password"
            autocomplete="current-password"
            maxlength={512}
            required
          />
        </label>
        <button
          class="w-full rounded-xl bg-[#183e2a] px-4 py-3 font-semibold text-white transition hover:bg-[#23583b] focus:outline-none focus:ring-3 focus:ring-[#b9ddc8]"
          type="submit"
        >
          {data.link ? "Ověřit heslo a propojit s SSO" : "Přihlásit se"}
        </button>
      </form>
      <a
        href="/login/sso"
        class="mt-3 block w-full rounded-xl border border-[#cad2cb] px-4 py-3 text-center font-semibold text-[#183e2a] hover:bg-[#f3f5f2]"
      >
        Přihlásit přes SSO
      </a>
    </section>
  </main>
));
