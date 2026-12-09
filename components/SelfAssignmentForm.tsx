export function SelfAssignmentForm({ organizations, csrfToken }: {
  organizations: { id: string; display_name: string }[];
  csrfToken: string;
}) {
  return (
    <form method="post" action="/users" class="mt-4">
      <input type="hidden" name="csrf_token" value={csrfToken} />
      <input type="hidden" name="action" value="assign_self" />
      <fieldset>
        <legend class="font-semibold">Vyberte subjekty pro svůj účet</legend>
        <div class="mt-2 max-h-72 space-y-2 overflow-y-auto">
          {organizations.map((org) => (
            <label key={org.id} class="flex items-center gap-3">
              <input
                type="checkbox"
                name="organization_id"
                value={org.id}
                class="size-4"
              />
              {org.display_name}
            </label>
          ))}
        </div>
      </fieldset>
      <button
        type="submit"
        class="mt-4 rounded-xl bg-[#183e2a] px-5 py-3 font-semibold text-white hover:bg-[#23583b]"
      >
        Přiřadit vybrané subjekty
      </button>
    </form>
  );
}
