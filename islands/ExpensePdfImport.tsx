import type { ItemTotalCheck } from "@/services/expense_import_validation.ts";
import type { ExpenseExtraction } from "@/routes/o/[organizationId]/expenses/extract.ts";
import {
  assignInvoiceFile,
  prepareInvoiceFile,
} from "@/client/prepare_invoice_file.ts";
import { INVOICE_FILE_ACCEPT } from "@/domain/expenses/files.ts";
import { mergeExpenseExtraction } from "@/domain/expenses/enrichment.ts";
import type { ContactFormInput } from "@/domain/contacts/types.ts";
import { useEffect, useRef, useState } from "preact/hooks";
import ExpenseForm, {
  type ExpenseFormProps,
  expenseInputFromForm,
} from "@/components/ExpenseForm.tsx";

export default function ExpensePdfImport(
  props: ExpenseFormProps & {
    expenseId?: string;
    attachments?: { id: string; filename: string }[];
    autoExtract?: boolean;
  },
) {
  const [attachmentId, setAttachmentId] = useState(
    props.attachments?.length === 1 ? props.attachments[0].id : "",
  );
  const [suggestedContact, setSuggestedContact] = useState<
    ContactFormInput | undefined
  >();
  const [contacts, setContacts] = useState(props.contacts);
  const pending = useRef(false);
  const autoStarted = useRef(false);
  useEffect(() => {
    if (props.autoExtract && attachmentId && !autoStarted.current) {
      autoStarted.current = true;
      void extract();
    }
  }, []);
  const [values, setValues] = useState(props.values);
  const [itemTotalCheck, setItemTotalCheck] = useState<ItemTotalCheck | null>(
    null,
  );
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState(props.error);
  const [busy, setBusy] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const selectionVersion = useRef(0);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const [proof, setProof] = useState("");
  const [version, setVersion] = useState(0);
  const [recipient, setRecipient] = useState("");
  const [source, setSource] = useState<"isdoc" | "openai">();
  const [verifiedByName, setVerifiedByName] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  async function selectFile(file: File | null) {
    const version = ++selectionVersion.current;
    setProof("");
    setRecipient("");
    setWarnings([]);
    setItemTotalCheck(null);
    setError(null);
    setSelectedFile(null);
    if (fileInput.current) assignInvoiceFile(fileInput.current, null);
    if (!file) {
      setPreparing(false);
      return;
    }
    setPreparing(true);
    try {
      const prepared = await prepareInvoiceFile(file);
      if (selectionVersion.current !== version) return;
      if (fileInput.current) assignInvoiceFile(fileInput.current, prepared);
      setSelectedFile(prepared);
    } catch (error) {
      if (selectionVersion.current === version) {
        setError(
          error instanceof Error
            ? error.message
            : "Soubor se nepodařilo připravit.",
        );
      }
    } finally {
      if (selectionVersion.current === version) setPreparing(false);
    }
  }

  async function extract() {
    const file = fileInput.current?.files?.[0];
    if (pending.current || preparing) return;
    if (!file && !(props.expenseId && attachmentId)) {
      setError("Vyberte PDF nebo obrázek faktury.");
      return;
    }
    if (file && file.size > 20 * 1024 * 1024) {
      setError("Soubor může mít nejvýše 20 MB.");
      return;
    }
    const currentForm = document.getElementById("new-expense");
    const current = currentForm instanceof HTMLFormElement
      ? expenseInputFromForm(new FormData(currentForm))
      : values;
    pending.current = true;
    setBusy(true);
    setError(null);
    setProof("");
    setRecipient("");
    setWarnings([]);
    setItemTotalCheck(null);
    try {
      const form = new FormData();
      form.set("csrf_token", props.csrfToken);
      if (props.expenseId) {
        form.set("expense_id", props.expenseId);
        form.set("attachment_id", attachmentId);
      } else if (file) form.set("pdf", file);
      const response = await fetch(
        `/o/${props.organizationId}/expenses/extract`,
        { method: "POST", body: form },
      );
      if (response.redirected || response.status === 401) {
        throw new Error(
          "Přihlášení vypršelo. Přihlaste se znovu a načtěte fakturu.",
        );
      }
      if (!response.headers.get("content-type")?.includes("application/json")) {
        throw new Error(
          "Server nemohl fakturu zpracovat. Zkuste to znovu nebo soubor odeberte a vyplňte náklad ručně.",
        );
      }
      if (!response.ok) {
        const { error }: { error?: string } = await response.json();
        throw new Error(error ?? "Doklad se nepodařilo zpracovat.");
      }
      const result: ExpenseExtraction = await response.json();
      setValues(
        mergeExpenseExtraction(
          current,
          result.values,
          Boolean(props.expenseId),
        ),
      );
      setItemTotalCheck(result.itemTotalCheck ?? null);
      setWarnings(result.warnings ?? []);
      setSuggestedContact(
        result.values.contactId || current.contactId
          ? undefined
          : result.supplier,
      );
      if (Array.isArray(result.contacts)) {
        setContacts((previous) => [
          ...previous.filter((contact) =>
            !result.contacts.some((fresh) => fresh.id === contact.id)
          ),
          ...result.contacts,
        ]);
      }
      setVersion((value) => value + 1);
      setProof(result.proof);
      setSource(result.source);
      setVerifiedByName(result.recipientVerification === "name");
      setRecipient(
        result.recipient.name || result.recipient.ico || result.recipient.dic,
      );
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Doklad se nepodařilo zpracovat.",
      );
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <>
      <section class="mt-6 rounded-xl border border-[#cad2cb] bg-[#f7f9f7] p-4">
        <h2 class="font-semibold">
          {props.expenseId ? "Doplnit z přílohy" : "Načíst náklad ze souboru"}
        </h2>
        <p class="mt-2 text-sm text-[#667169]">
          Pokud PDF obsahuje ISDOC, načteme údaje přímo z něj. PDF bez ISDOC a
          obrázky zpracuje OpenAI. Ověříme odběratele vůči vybrané firmě.
        </p>
        {props.expenseId
          ? (
            <label class="mt-4 block text-sm font-medium">
              Uložená příloha
              <select
                value={attachmentId}
                disabled={busy || preparing}
                onChange={(event) => setAttachmentId(event.currentTarget.value)}
                class="mt-2 w-full rounded-xl border border-[#cad2cb] bg-white px-4 py-3"
              >
                <option value="">Vyberte přílohu</option>
                {props.attachments?.map((file) => (
                  <option key={file.id} value={file.id}>{file.filename}</option>
                ))}
              </select>
              {!props.attachments?.length && (
                <span class="mt-2 block text-[#667169]">
                  Nejprve nahrajte PDF nebo obrázek faktury v detailu nákladu.
                </span>
              )}
            </label>
          )
          : (
            <div
              class={`mt-4 rounded-xl border-2 border-dashed p-5 transition-colors ${
                dragging
                  ? "border-[#277a4c] bg-[#e5f3e9]"
                  : "border-[#a9bcae] bg-white"
              }`}
              onDragEnter={(event) => {
                event.preventDefault();
                if (!busy && !preparing) {
                  dragDepth.current++;
                  setDragging(true);
                }
              }}
              onDragOver={(event) => {
                event.preventDefault();
                if (event.dataTransfer) {
                  event.dataTransfer.dropEffect = busy || preparing
                    ? "none"
                    : "copy";
                }
              }}
              onDragLeave={(event) => {
                event.preventDefault();
                dragDepth.current = Math.max(0, dragDepth.current - 1);
                if (!dragDepth.current) setDragging(false);
              }}
              onDrop={(event) => {
                event.preventDefault();
                dragDepth.current = 0;
                setDragging(false);
                if (busy || preparing || !event.dataTransfer) return;
                const files = event.dataTransfer.files;
                if (files.length !== 1) {
                  setError("Přetáhněte prosím právě jeden soubor.");
                  return;
                }
                // Keep the actual input populated so the PDF is submitted with the expense.
                if (fileInput.current) fileInput.current.files = files;
                selectFile(files[0]);
              }}
            >
              <p class="font-semibold text-[#183e2a]">
                Přetáhněte PDF nebo fotografii faktury sem
              </p>
              <p class="mt-1 text-sm text-[#667169]">
                nebo klikněte na tlačítko Vybrat soubor. PDF, JPG, PNG, HEIC a
                HEIF do 20 MB. HEIC/HEIF se převede na JPEG a uloží jako
                obrázek.
              </p>
              <input
                ref={fileInput}
                type="file"
                name="pdf"
                form="new-expense"
                accept={INVOICE_FILE_ACCEPT}
                disabled={busy || preparing}
                class="mt-4 block w-full rounded-lg text-sm text-[#667169] file:mr-4 file:cursor-pointer file:rounded-xl file:border-0 file:bg-[#183e2a] file:px-4 file:py-3 file:font-semibold file:text-white hover:file:bg-[#23583b] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#277a4c] disabled:opacity-50"
                aria-label="Vybrat fakturu"
                onChange={() =>
                  selectFile(fileInput.current?.files?.[0] ?? null)}
              />
              {selectedFile && (
                <div class="mt-3 flex flex-wrap items-center justify-between gap-3">
                  <p role="status" class="break-all text-sm text-[#183e2a]">
                    {selectedFile.name} ·{" "}
                    {(selectedFile.size / 1024 / 1024).toLocaleString("cs-CZ", {
                      maximumFractionDigits: 2,
                    })} MB
                  </p>
                  <button
                    type="button"
                    disabled={busy || preparing}
                    onClick={() => selectFile(null)}
                    class="rounded-lg px-3 py-2 text-sm font-semibold text-[#962f25] hover:bg-[#fff5f3] disabled:opacity-50"
                  >
                    Odebrat soubor
                  </button>
                </div>
              )}
            </div>
          )}
        <button
          type="button"
          disabled={busy || preparing ||
            (props.expenseId ? !attachmentId : !selectedFile)}
          onClick={extract}
          class="mt-4 rounded-xl bg-[#183e2a] px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50"
        >
          {busy
            ? "Zpracovávám doklad…"
            : props.expenseId
            ? "Doplnit z přílohy"
            : "Načíst a ověřit fakturu"}
        </button>
        {preparing && (
          <p role="status" class="mt-3 text-sm text-[#277a4c]">
            Připravuji soubor; převod HEIC může chvíli trvat…
          </p>
        )}
        {itemTotalCheck && (
          <p
            role={itemTotalCheck.status === "match" ? "status" : "alert"}
            class={`mt-3 rounded-lg p-3 text-sm ${
              itemTotalCheck.status === "match"
                ? "bg-green-50 text-[#277a4c]"
                : "bg-amber-50 text-[#8a4f15]"
            }`}
          >
            Kontrola při načtení: {itemTotalCheck.message}
          </p>
        )}
        {warnings.length > 0 && (
          <div
            role="alert"
            class="mt-4 space-y-2 rounded-xl border border-[#e5c56e] bg-[#fff8e1] px-4 py-3 text-sm text-[#76510c]"
          >
            {warnings.map((message) => <p key={message}>{message}</p>)}
          </div>
        )}
        {recipient && (
          <p role="status" class="mt-3 text-sm text-[#277a4c]">
            {source === "isdoc"
              ? "Údaje načteny z ISDOC. "
              : "Údaje načteny pomocí OpenAI. "}
            {verifiedByName
              ? "Odběratel se shoduje podle názvu"
              : "Odběratel ověřen podle IČO/DIČ"}: {recipient}.
            {verifiedByName &&
              " Na faktuře chybí IČO a DIČ odběratele; zkontrolujte prosím jeho údaje."}
            {" "}
            {props.expenseId
              ? "Navržené údaje zkontrolujte a potvrďte tlačítkem Uložit změny."
              : "Soubor se připojí při uložení nákladu."}
          </p>
        )}
      </section>
      <ExpenseForm
        key={version}
        {...props}
        contacts={contacts}
        suggestedContact={suggestedContact}
        busy={busy || preparing}
        values={values}
        error={error}
        formId="new-expense"
        multipart={!props.expenseId}
        pdfProof={proof}
        disabled={busy || preparing || (Boolean(selectedFile) && !proof)}
      />
    </>
  );
}
