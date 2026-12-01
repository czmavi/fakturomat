import { InvoiceDeletionService } from "@/services/invoice_deletion_service.ts";
import { withRuntime } from "@/config/runtime.ts";
import { getDb } from "@/database/client.ts";
import { money } from "@/database/d1.ts";
import { getAuth } from "@/services/better_auth.ts";
import { LEGACY_TEST_PASSWORD_HASH } from "./auth_test_helper.ts";
import { assert, rejects, testRuntime } from "./d1_test_helper.ts";
import { D1OrganizationRepository } from "@/repositories/organization_repository.ts";
import { D1ContactRepository } from "@/repositories/contact_repository.ts";
import { D1BankAccountRepository } from "@/repositories/bank_account_repository.ts";
import { D1BankConnectionRepository } from "@/repositories/bank_connection_repository.ts";
import { D1InvoiceNumberSequenceRepository } from "@/repositories/invoice_number_sequence_repository.ts";
import { D1InvoiceRepository } from "@/repositories/invoice_repository.ts";
import { D1InvoiceTemplateRepository } from "@/repositories/invoice_template_repository.ts";
import { D1ExpenseRepository } from "@/repositories/expense_repository.ts";
import { D1BankTransactionRepository } from "@/repositories/bank_transaction_repository.ts";
import { D1InvoicePaymentRepository } from "@/repositories/invoice_payment_repository.ts";
import { D1ExpensePaymentRepository } from "@/repositories/expense_payment_repository.ts";
import { D1DashboardRepository } from "@/repositories/dashboard_repository.ts";
import { createBankConnectionService } from "@/services/banking/bank_connection_service.ts";
import { InvoiceService } from "@/services/invoice_service.ts";
import { ExpenseService } from "@/services/expense_service.ts";
import {
  getInvoiceDocumentDownloadTarget,
  InvoiceDocumentService,
} from "@/services/invoice_document_service.ts";
import { readEmbeddedIsdoc } from "@/services/pdf/isdoc_attachment.ts";
import { ExpensePdfService } from "@/services/expense_pdf_service.ts";
import { PdfLibRenderer } from "@/services/pdf/pdf_lib_renderer.ts";
import {
  R2DocumentStorage,
  R2ObjectStorage,
} from "@/services/storage/r2_storage.ts";
import { D1InvoiceDocumentRepository } from "@/repositories/invoice_document_repository.ts";

Deno.test("outgoing payments match one expense only for an unambiguous amount, currency and symbol", async () => {
  const env = testRuntime();
  try {
    await withRuntime(env, async () => {
      const sql = getDb();
      await sql`INSERT INTO users (id,email,display_name) VALUES ('u','u@example.test','Owner')`;
      await sql`INSERT INTO organizations (id,type,official_name,display_name) VALUES ('org','SRO','Firma','Firma')`;
      await sql`INSERT INTO organization_memberships (organization_id,user_id,role) VALUES ('org','u','OWNER')`;
      await sql`INSERT INTO bank_accounts (id,organization_id,name,currency,account_number,bank_code)
        VALUES ('bank','org','Main','CZK','123456789','2010'), ('other','org','Other','CZK','987654321','2010')`;
      const addExpense = (
        id: string,
        vs: string,
        number: string,
        currency = "CZK",
      ) =>
        sql`INSERT INTO expenses (id,organization_id,document_type,supplier_name,description,
          supplier_invoice_number,invoice_details,currency,total_amount)
          VALUES (${id},'org','INVOICE','Supplier','Expense',${number},
            ${sql.json({ variableSymbol: vs })},${currency},10000)`;
      const addMovement = (
        id: string,
        vs: string,
        amount = -10000,
        account = "bank",
      ) =>
        sql`INSERT INTO bank_transactions (id,organization_id,bank_account_id,provider,provider_transaction_id,
          booking_date,currency,amount,variable_symbol,raw_data)
          VALUES (${id},'org',${account},'FIO',${id},'2026-11-05','CZK',${amount},${vs},'{}')`;
      await addExpense("exact", "00042", "wrong-number");
      await addMovement("one", "42");
      await addExpense("legacy", "", "73");
      await addMovement("two", "73");
      await addExpense("dup-1", "12", "");
      await addExpense("dup-2", "12", "");
      await addMovement("three", "12");
      await addExpense("ambiguous", "99", "");
      await addMovement("four", "99");
      await addMovement("five", "99", -10000, "other");
      await addExpense("wrong-currency", "13", "", "EUR");
      await addMovement("six", "13");
      await addExpense("wrong-amount", "14", "");
      await addMovement("seven", "14", -9999);
      await addExpense("incoming", "15", "");
      await addMovement("eight", "15", 10000);
      await addExpense("explicit-wins", "16", "17");
      await addMovement("nine", "17");
      await addExpense("other-account", "18", "");
      await addMovement("ten", "18", -10000, "other");
      const repo = new D1ExpensePaymentRepository();
      const scope = {
        organizationId: "org",
        bankAccountId: "bank",
        userId: "u",
      };
      assert(
        await repo.autoMatchForUser({ ...scope, userId: "outsider" }) === 0,
      );
      assert(await repo.autoMatchForUser(scope) === 2);
      assert(await repo.autoMatchForUser(scope) === 0);
      for (const [expense, movement] of [["exact", "one"], ["legacy", "two"]]) {
        const [p] = await repo.listForExpenseForUser("org", expense, "u");
        assert(
          p?.matchType === "AUTO" && p.bankTransactionId === movement &&
            p.amount === "1.00",
        );
      }
    });
  } finally {
    env.DB.sqlite.close();
  }
});

Deno.test("D1/R2 lifecycle, exact amounts, authentication, immutable documents, tenant scope and payments", async () => {
  const env = testRuntime();
  try {
    await withRuntime(env, async () => {
      const sql = getDb();
      const userId = crypto.randomUUID();
      const organizationId = crypto.randomUUID();
      await sql`INSERT INTO users(id,email,display_name,email_verified) VALUES (${userId}, 'owner@example.test', 'Owner', true)`;
      await sql`INSERT INTO auth_accounts(id,account_id,provider_id,user_id,password) VALUES (${crypto.randomUUID()}, ${userId}, 'credential', ${userId}, ${LEGACY_TEST_PASSWORD_HASH})`;
      const auth = getAuth();
      // Legacy hashes remain byte-for-byte usable after PostgreSQL export.
      const response = await auth.handler(
        new Request("http://fakturomat.test/api/auth/sign-in/email", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://fakturomat.test",
          },
          body: JSON.stringify({
            email: "owner@example.test",
            password: "integration-password",
          }),
        }),
      );
      assert(
        response.status === 200,
        `login ${response.status}: ${await response.clone().text()}`,
      );
      const cookie = response.headers.get("set-cookie")!;
      assert(cookie.includes("session_token"), "missing session cookie");
      const session = await auth.api.getSession({
        headers: new Headers({ cookie }),
      });
      assert(session?.user.id === userId, "D1 session lookup");
      await new D1OrganizationRepository().createWithOwner({
        id: organizationId,
        ownerUserId: userId,
        type: "SRO",
        officialName: "Firma s.r.o.",
        displayName: "Firma",
      });
      const scope = { organizationId, userId };
      assert(
        (await new D1OrganizationRepository().listForUser(userId)).length === 1,
      );
      assert(
        await new D1OrganizationRepository().findForUser(
          organizationId,
          crypto.randomUUID(),
        ) === null,
      );
      const contact = await new D1ContactRepository().createForUser({
        ...scope,
        id: crypto.randomUUID(),
        type: "COMPANY",
        name: "Odběratel",
        ico: null,
        dic: null,
        street: null,
        city: null,
        postalCode: null,
        country: "CZ",
        email: null,
        phone: null,
        defaultDueDays: null,
        note: null,
      });
      assert(contact);
      const bankRepo = new D1BankAccountRepository();
      const bank = await bankRepo.createForUser({
        ...scope,
        id: crypto.randomUUID(),
        name: "Fio",
        bankName: null,
        accountPrefix: null,
        accountNumber: "123456789",
        bankCode: "2010",
        iban: null,
        bic: null,
        currency: "CZK",
        isDefault: true,
        isActive: true,
      });
      assert(bank?.isDefault);
      const sequences = new D1InvoiceNumberSequenceRepository();
      const sequence = (await sequences.listForUser(organizationId, userId))[0];
      const invoiceRepo = new D1InvoiceRepository();
      const invoices = new InvoiceService(invoiceRepo);
      const draftInput = {
        ...scope,
        contactId: contact.id,
        numberSequenceId: sequence.id,
        bankAccountId: bank.id,
        invoiceTemplateId: "10000000-0000-4000-8000-000000000001",
        variableSymbol: "123",
        issueDate: "2026-10-18",
        dueDate: "2026-10-31",
        currency: "CZK",
        note: "Příliš žluťoučký kůň",
        items: [{
          description: "Služba & péče <web>",
          quantity: "2",
          unit: 'ks "A"',
          unitPrice: "0.10",
        }],
      };
      const draft = await invoices.createDraft(draftInput);
      assert(draft?.total === "0.20");
      const storage = new R2DocumentStorage(env.DOCUMENTS);
      const preparer = new InvoiceDocumentService(
        new PdfLibRenderer(),
        storage,
      );
      const issued = await invoiceRepo.issueForUser({
        ...scope,
        invoiceId: draft.id,
      }, preparer);
      assert(issued.kind === "issued", JSON.stringify(issued));
      const doc = await new D1InvoiceDocumentRepository().findPdfForUser(
        organizationId,
        draft.id,
        userId,
      );
      assert(doc?.storageProvider === "r2");
      const download = await getInvoiceDocumentDownloadTarget(
        storage,
        doc,
        "faktura.pdf",
      );
      assert(download.kind === "local" && download.data.length > 1000);
      const xml = await readEmbeddedIsdoc(download.data);
      assert(xml?.includes(`<UUID>${draft.id}</UUID>`));
      const imported = await new ExpensePdfService({ apiKey: "", model: "" })
        .extract(
          new File([download.data.slice().buffer], "vystavena.pdf", {
            type: "application/pdf",
          }),
          { ico: null, dic: null, officialName: contact.name },
        );
      assert(
        imported.source === "isdoc" &&
          imported.recipientVerification === "name",
      );
      assert(
        imported.itemTotalCheck.status === "match" &&
          imported.values.totalAmount === "0.20",
      );
      assert(
        imported.values.details?.items[0].description ===
          draftInput.items[0].description,
      );
      assert(
        imported.values.details?.items[0].unit === draftInput.items[0].unit,
      );
      assert(
        imported.values.dueDate === draftInput.dueDate &&
          imported.values.details?.variableSymbol === draftInput.variableSymbol,
      );

      await rejects(() =>
        storage.put({
          key: doc.storageKey,
          data: new Uint8Array([1]),
          contentType: "application/pdf",
        })
      );
      await rejects(() =>
        sql`UPDATE invoices SET total = 500 WHERE id = ${draft.id}`
      );
      await rejects(() =>
        sql`DELETE FROM invoice_items WHERE invoice_id = ${draft.id}`
      );
      await rejects(() =>
        sql`UPDATE invoice_documents SET sha256 = ${
          "a".repeat(64)
        } WHERE id = ${doc.id}`
      );
      assert(
        await invoiceRepo.findForUser(
          organizationId,
          draft.id,
          crypto.randomUUID(),
        ) === null,
      );
      // Regeneration keeps issued data and all prior documents intact.
      const snapshot = await invoiceRepo.findForUser(
        organizationId,
        draft.id,
        userId,
      );
      assert(snapshot?.templateVersionId);
      const issuedVersion = await new D1InvoiceTemplateRepository()
        .findVersionForUser(
          snapshot.invoiceTemplateId,
          snapshot.templateVersionId,
          scope,
        );
      assert(issuedVersion);
      const documents = new D1InvoiceDocumentRepository();
      const replacement = await preparer.prepare(snapshot, issuedVersion);
      assert(
        !await documents.addRevisionForUser(
          organizationId,
          draft.id,
          crypto.randomUUID(),
          replacement,
        ),
      );
      assert(
        (await documents.findPdfForUser(organizationId, draft.id, userId))
          ?.id === doc.id,
      );
      assert(
        await documents.addRevisionForUser(
          organizationId,
          draft.id,
          userId,
          replacement,
        ),
      );
      const latest = await documents.findPdfForUser(
        organizationId,
        draft.id,
        userId,
      );
      assert(latest?.id === replacement.id);
      assert(latest.storageKey !== doc.storageKey);
      assert(
        await documents.findPdfForUser(
          organizationId,
          draft.id,
          crypto.randomUUID(),
        ) === null,
      );
      assert(
        JSON.stringify(
          await invoiceRepo.findForUser(organizationId, draft.id, userId),
        ) === JSON.stringify(snapshot),
      );
      assert(
        (await getInvoiceDocumentDownloadTarget(storage, doc, "original.pdf"))
          .kind === "local",
      );
      const regenerated = await getInvoiceDocumentDownloadTarget(
        storage,
        latest,
        "latest.pdf",
      );
      assert(
        regenerated.kind === "local" &&
          await readEmbeddedIsdoc(regenerated.data) === xml,
      );
      await rejects(() =>
        sql`UPDATE invoice_document_revisions SET sha256 = ${
          "a".repeat(64)
        } WHERE id = ${replacement.id}`
      );
      await rejects(() =>
        sql`DELETE FROM invoice_document_revisions WHERE id = ${replacement.id}`
      );
      const secondReplacement = await preparer.prepare(snapshot, issuedVersion);
      assert(
        await documents.addRevisionForUser(
          organizationId,
          draft.id,
          userId,
          secondReplacement,
        ),
      );
      assert(
        (await documents.findPdfForUser(organizationId, draft.id, userId))
          ?.id === secondReplacement.id,
      );
      const anotherDraft = await invoices.createDraft(draftInput);
      assert(anotherDraft);
      assert(
        !await documents.addRevisionForUser(
          organizationId,
          anotherDraft.id,
          userId,
          await preparer.prepare(snapshot, issuedVersion),
        ),
      );
      // Batch failure must roll back earlier writes.
      const failedId = crypto.randomUUID();
      await rejects(() =>
        sql.begin((tx) => {
          tx.queue(
            tx`INSERT INTO contacts(id,organization_id,type,name) VALUES (${failedId},${organizationId},'COMPANY','Rollback')`,
          );
          tx.queue(
            tx`INSERT INTO users(id,email,display_name) VALUES (${userId},'duplicate@example.test','Duplicate')`,
          );
        })
      );
      assert(
        !(await sql`SELECT id FROM contacts WHERE id = ${failedId}`).length,
      );
      const templates = new D1InvoiceTemplateRepository();
      const version = await templates.createVersion({
        ...scope,
        templateId: draftInput.invoiceTemplateId,
        copyTemplateId: crypto.randomUUID(),
        copyBaseVersionId: crypto.randomUUID(),
        versionId: crypto.randomUUID(),
        name: "Kopie",
        description: null,
        html: "<p>{{invoice.number}}</p>",
        css: "p { color: black; }",
        createdBy: userId,
      });
      assert(version?.version === 2, "template copy");
      const expenseRepo = new D1ExpenseRepository();
      const expense = await new ExpenseService(expenseRepo).create({
        ...scope,
        contactId: "",
        documentType: "INVOICE",
        supplierName: "Dodavatel",
        supplierInvoiceNumber: "1",
        issueDate: "2026-10-18",
        taxableSupplyDate: "",
        dueDate: "",
        paymentDate: "",
        description: "Náklad",
        categoryId: "",
        currency: "CZK",
        totalAmount: "0.30",
        note: "",
        vatLines: [],
      });
      assert(expense?.totalAmount === "0.30");
      const connections = createBankConnectionService(
        new D1BankConnectionRepository(),
      );
      const connectionInput = {
        ...scope,
        bankAccountId: bank.id,
        token: "FioTestToken1234567890",
        enabled: true,
      };
      assert(
        (await connections.configureFio(connectionInput))?.status ===
          "CONFIGURED",
      );
      assert(
        (await connections.credentialsForSync(connectionInput))?.token ===
          connectionInput.token,
      );
      assert(
        await connections.configureFio({
          ...connectionInput,
          userId: crypto.randomUUID(),
        }) === null,
      );
      const movements = new D1BankTransactionRepository();
      const movement = {
        bookingDate: "2026-10-18",
        currency: "CZK",
        counterpartyAccount: null,
        counterpartyBankCode: null,
        counterpartyName: null,
        variableSymbol: "123",
        constantSymbol: null,
        specificSymbol: null,
        message: null,
        rawData: { test: true },
      };
      const batch = {
        ...scope,
        bankAccountId: bank.id,
        provider: "FIO" as const,
        transactions: [{
          ...movement,
          providerTransactionId: "in",
          amount: "0.2000",
        }, { ...movement, providerTransactionId: "out", amount: "-0.4000" }],
        balance: { amount: "1.2345", currency: "CZK", date: "2026-10-18" },
      };
      assert((await movements.importForUser(batch))?.inserted === 2);
      assert((await movements.importForUser(batch))?.inserted === 0);
      const rows = await movements.listForUser({
        ...scope,
        bankAccountId: bank.id,
        direction: "ALL",
        dateFrom: null,
        dateTo: null,
      });
      const outgoing = rows.find((r) => r.providerTransactionId === "out")!;
      const payments = new D1InvoicePaymentRepository();
      assert(
        await payments.autoMatchForUser({
          ...scope,
          bankAccountId: bank.id,
        }) === 1,
      );
      assert(
        (await invoiceRepo.findForUser(organizationId, draft.id, userId))
          ?.status === "PAID",
      );
      const expensePayments = new D1ExpensePaymentRepository();
      const match = await expensePayments.manualMatchForUser({
        ...scope,
        expenseId: expense.id,
        bankTransactionId: outgoing.id,
      });
      assert(
        match.kind === "matched" && match.payment.amount === "0.30" &&
          match.payment.matchType === "MANUAL",
        JSON.stringify(match),
      );
      await rejects(() =>
        sql`INSERT INTO expense_payments(id,organization_id,expense_id,bank_transaction_id,amount) VALUES (${crypto.randomUUID()},${organizationId},${expense.id},${outgoing.id},${
          money("0.10")
        })`
      );
      const dashboard = await new D1DashboardRepository().getForUser({
        ...scope,
        dateFrom: "2026-10-01",
        dateTo: "2026-10-31",
        today: "2026-10-18",
      });
      assert(
        dashboard?.incomeTotals[0].amount === "0.20",
        JSON.stringify(dashboard),
      );
      assert(
        await expensePayments.unmatchForUser({
          ...scope,
          paymentId: match.payment.id,
        }),
      );
      const objectStorage = new R2ObjectStorage(env.FILES);
      await objectStorage.put(
        "organizations/test/logo.png",
        new Uint8Array([1, 2, 3]),
      );
      assert(
        (await objectStorage.get("organizations/test/logo.png"))?.data
          .length === 3,
      );
      await objectStorage.delete("organizations/test/logo.png");
      assert(await objectStorage.get("organizations/test/logo.png") === null);
      await rejects(() => objectStorage.get("../escape"));
      const deletion = new InvoiceDeletionService(sql, env.DOCUMENTS);
      const deleteInput = { ...scope, invoiceId: draft.id };
      assert(
        await deletion.deleteForUser({
          ...deleteInput,
          userId: crypto.randomUUID(),
        }) === "not_found",
      );
      assert(await invoiceRepo.findForUser(organizationId, draft.id, userId));
      await rejects(() => sql`DELETE FROM invoices WHERE id = ${draft.id}`);
      // A failure in the database must roll back metadata, permits and cleanup work.
      env.DB.sqlite.exec(
        "CREATE TRIGGER test_delete_failure BEFORE DELETE ON invoices BEGIN SELECT RAISE(ABORT, 'test deletion failure'); END;",
      );
      await rejects(() => deletion.deleteForUser(deleteInput));
      assert(await invoiceRepo.findForUser(organizationId, draft.id, userId));
      assert((await sql`SELECT * FROM invoice_deletion_permits`).length === 0);
      assert((await sql`SELECT * FROM invoice_pdf_cleanup`).length === 0);
      env.DB.sqlite.exec("DROP TRIGGER test_delete_failure");
      // Keep a later invoice to exercise reuse of a gap, rather than resetting the counter.
      const laterDraft = await invoices.createDraft(draftInput);
      assert(laterDraft);
      const laterInvoice = await invoiceRepo.issueForUser({
        ...scope,
        invoiceId: laterDraft.id,
      }, preparer);
      assert(laterInvoice.kind === "issued");
      const keys = await sql<
        { storage_key: string }[]
      >`SELECT storage_key FROM invoice_documents WHERE invoice_id = ${draft.id} UNION ALL SELECT storage_key FROM invoice_document_revisions WHERE invoice_id = ${draft.id}`;
      const failingDeletion = new InvoiceDeletionService(sql, {
        delete() {
          return Promise.reject(new Error("simulated R2 failure"));
        },
      });
      assert(
        await failingDeletion.deleteForUser(deleteInput) === "cleanup_pending",
      );
      assert(
        await invoiceRepo.findForUser(organizationId, draft.id, userId) ===
          null,
      );
      assert(
        (await sql`SELECT * FROM invoice_payments WHERE invoice_id = ${draft.id}`)
          .length === 0,
      );
      assert(
        (await sql`SELECT * FROM invoice_items WHERE invoice_id = ${draft.id}`)
          .length === 0,
      );
      assert(
        (await sql`SELECT * FROM invoice_documents WHERE invoice_id = ${draft.id}`)
          .length === 0,
      );
      assert(
        (await sql`SELECT * FROM invoice_document_revisions WHERE invoice_id = ${draft.id}`)
          .length === 0,
      );
      assert(
        (await sql`SELECT * FROM bank_transactions WHERE organization_id = ${organizationId}`)
          .length === 2,
      );
      assert(
        await deletion.deleteForUser({
          ...deleteInput,
          userId: crypto.randomUUID(),
        }) === "not_found",
      );
      assert(await deletion.deleteForUser(deleteInput) === "deleted");
      for (const key of keys) {
        assert(await env.DOCUMENTS.get(key.storage_key) === null);
      }
      assert((await sql`SELECT * FROM invoice_pdf_cleanup`).length === 0);
      const replacementDraft = await invoices.createDraft({
        ...draftInput,
        variableSymbol: "",
      });
      assert(replacementDraft);
      const reused = await invoiceRepo.issueForUser({
        ...scope,
        invoiceId: replacementDraft.id,
      }, preparer);
      assert(
        reused.kind === "issued" &&
          reused.invoice.number === issued.invoice.number,
      );
      assert(
        (await invoiceRepo.findForUser(organizationId, laterDraft.id, userId))
          ?.number === laterInvoice.invoice.number,
      );
      // Draft deletion never releases a number.
      assert(
        await deletion.deleteForUser({
          ...scope,
          invoiceId: anotherDraft.id,
        }) === "deleted",
      );
      assert((await sql`SELECT * FROM released_invoice_numbers`).length === 0);
      // Reuse also works for the last issued invoice and preserves the sequence counter.
      assert(
        await deletion.deleteForUser({ ...scope, invoiceId: laterDraft.id }) ===
          "deleted",
      );
      const lastDraft = await invoices.createDraft(draftInput);
      assert(lastDraft);
      const lastReused = await invoiceRepo.issueForUser({
        ...scope,
        invoiceId: lastDraft.id,
      }, preparer);
      assert(
        lastReused.kind === "issued" &&
          lastReused.invoice.number === laterInvoice.invoice.number,
      );
      await auth.api.signOut({ headers: new Headers({ cookie }) });
      assert(
        await auth.api.getSession({ headers: new Headers({ cookie }) }) ===
          null,
      );
    });
  } finally {
    env.DB.sqlite.close();
  }
});
