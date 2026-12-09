import { page } from "fresh";
import { Head } from "fresh/runtime";
import { define } from "@/utils.ts";
import { D1OrganizationRepository } from "@/repositories/organization_repository.ts";
import { UserManagementService } from "@/services/user_management_service.ts";
import { SelfAssignmentForm } from "@/components/SelfAssignmentForm.tsx";

export const handler = define.handlers(async (ctx) => {
  const user = ctx.state.user;
  if (user === null) return ctx.redirect("/login");

  const organizations = await new D1OrganizationRepository().listForUser(
    user.id,
  );
  if (organizations[0]) {
    return ctx.redirect(`/o/${organizations[0].id}/dashboard`);
  }

  const available = user.isAdmin
    ? await new UserManagementService().listOrganizations(user)
    : [];
  return page({ user, available });
});

export default define.page<typeof handler>(({ data, state }) => (
  <main class="min-h-screen bg-[#f3f5f2]">
    <Head>
      <title>Přehled · Fakturomat</title>
    </Head>
    <header class="border-b border-[#dce2dc] bg-white">
      <div class="mx-auto flex max-w-6xl items-center justify-between px-5 py-4">
        <div class="flex items-center gap-3">
          <div class="grid size-9 place-items-center rounded-xl bg-[#183e2a] font-bold text-white">
            F
          </div>
          <span class="font-semibold text-[#183e2a]">Fakturomat</span>
        </div>
        {state.user?.isAdmin && (
          <a href="/users" class="text-sm font-semibold text-[#277a4c]">
            Uživatelé
          </a>
        )}
        <form method="post" action="/logout">
          <input type="hidden" name="csrf_token" value={state.csrfToken} />
          <button
            class="rounded-lg px-3 py-2 text-sm font-medium text-[#556159] hover:bg-[#edf1ed]"
            type="submit"
          >
            Odhlásit se
          </button>
        </form>
      </div>
    </header>
    <section class="mx-auto max-w-6xl px-5 py-12">
      <p class="text-sm font-medium text-[#277a4c]">
        Přístup k subjektům
      </p>
      <h1 class="mt-2 text-3xl font-semibold tracking-tight">
        Dobrý den, {data.user.displayName}
      </h1>
      <p class="mt-3 max-w-2xl leading-7 text-[#667169]">
        {data.user.isAdmin
          ? data.available.length
            ? "Zatím nemáte přiřazený žádný subjekt. Vyberte si, se kterými chcete pracovat."
            : "Ve Fakturomatu zatím není žádný subjekt. Vytvořte první, abyste mohli začít spravovat doklady."
          : "Zatím nemáte přiřazenou žádnou organizaci. Požádejte správce o přidělení přístupu."}
      </p>
      {data.available.length > 0 && (
        <SelfAssignmentForm
          organizations={data.available}
          csrfToken={state.csrfToken}
        />
      )}
      {data.user.isAdmin && (
        <a
          href="/organizations/new"
          class={data.available.length
            ? "mt-6 inline-block font-semibold text-[#277a4c] underline"
            : "mt-7 inline-flex rounded-xl bg-[#183e2a] px-5 py-3 font-semibold text-white hover:bg-[#23583b]"}
        >
          {data.available.length
            ? "Vytvořit nový subjekt"
            : "Vytvořit první subjekt"}
        </a>
      )}
    </section>
  </main>
));
