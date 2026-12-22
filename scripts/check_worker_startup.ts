import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { resolve } from "node:path";
import { mockIssuer } from "@/tests/caretsix_issuer.ts";
import { hashPassword } from "better-auth/crypto";

// Keep semicolons in quoted SQL and complete CREATE TRIGGER bodies together.
export function splitSql(source: string): string[] {
  const result: string[] = [];
  let part = "";
  let quote = false;
  let comment = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (comment) {
      if (c === "\n") comment = false;
      else continue;
    }
    if (!quote && c === "-" && source[i + 1] === "-") {
      comment = true;
      i++;
      continue;
    }
    part += c;
    if (c === "'") {
      if (quote && source[i + 1] === "'") {
        part += source[++i];
        continue;
      }
      quote = !quote;
    }
    if (
      c === ";" && !quote &&
      (!/^\s*CREATE TRIGGER/i.test(part) || /\bEND;\s*$/i.test(part))
    ) {
      result.push(part.trim());
      part = "";
    }
  }
  if (part.trim()) result.push(part.trim());
  return result;
}
if (import.meta.main) {
  const modules: { type: "ESModule"; path: string }[] = [{
    type: "ESModule",
    path: resolve("_fresh/server/index.mjs"),
  }];
  for await (const entry of Deno.readDir("_fresh/server/assets")) {
    if (entry.name.endsWith(".mjs")) {
      modules.push({
        type: "ESModule",
        path: resolve("_fresh/server/assets", entry.name),
      });
    }
  }
  const canary = "synthetic-collector-secret-not-for-client";
  const fioToken = "synthetic-fio-worker-test";
  const sso = await mockIssuer();
  const sensitive: string[] = [];
  let fioRequests = 0;
  const exportedHealth: number[] = [];
  const exceptionExport = Promise.withResolvers<void>();
  const missingPath = "/missing-telemetry-test";
  const missingExport = Promise.withResolvers<void>();
  let invalidExport = false;
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules,
    unsafeTriggerHandlers: true,
    outboundService: async (request: Request) => {
      const url = new URL(request.url);
      if (url.origin === "https://sso.caretsix.com") {
        return sso.send(url, {
          method: request.method,
          headers: request.headers,
          body: request.method === "POST" ? await request.text() : undefined,
        });
      }
      if (url.origin === "https://fioapi.fio.cz") {
        fioRequests++;
        const prefix = `/v1/rest/periods/${fioToken}/`;
        const summer =
          url.pathname === prefix + "2026-02-28/2026-03-29/transactions.json";
        if (
          request.method !== "GET" ||
          (!summer &&
            url.pathname !== prefix + "2026-11-01/2026-11-30/transactions.json")
        ) return new Response(null, { status: 400 });
        return Response.json({
          accountStatement: {
            info: { accountId: "123456789", bankId: "2010", currency: "CZK" },
            transactionList: {
              transaction: summer ? [] : [{
                column22: { value: 12345 },
                column0: { value: "2026-11-05+0100" },
                column1: { value: -121 },
                column5: { value: 123 },
                column14: { value: "CZK" },
              }],
            },
          },
        });
      }
      const raw = await request.text();
      const spans = JSON.parse(raw).resourceSpans[0].scopeSpans[0].spans;
      const status = Number(
        spans[0].attributes.find((a: { key: string }) =>
          a.key === "http.response.status_code"
        )?.value.intValue,
      );
      const path = spans[0].attributes.find((a: { key: string }) =>
        a.key === "url.path"
      )?.value.stringValue;
      if (
        request.url !== "https://controlpanel.caretsix.com/v1/traces" ||
        request.method !== "POST" ||
        request.headers.get("authorization") !== "Bearer " + canary ||
        request.headers.has("origin") || request.headers.has("cookie") ||
        request.headers.has("content-encoding") ||
        spans.length !== 1 || raw.includes(canary) || sensitive.some((value) =>
          raw.includes(value)
        ) ||
        (status >= 400 && path !== missingPath && spans[0].status.code !== 2)
      ) invalidExport = true;
      if (path === missingPath) {
        if (
          status !== 404 || spans[0].status.code !== 0 ||
          spans[0].events.length !== 0
        ) invalidExport = true;
        missingExport.resolve();
      }
      if (
        status === 500 && spans[0].events?.length === 1 &&
        spans[0].events[0].name === "exception"
      ) exceptionExport.resolve();
      if (spans[0].name === "GET /health") {
        const dbStatus = spans[0].attributes.find((a: { key: string }) =>
          a.key === "health.db.status"
        )?.value.stringValue;
        if (dbStatus !== (status === 503 ? "error" : "ok")) {
          invalidExport = true;
        }
        if (status === 200) {
          const sqlMs = spans[0].attributes.find((a: { key: string }) =>
            a.key === "health.db.sql_duration_ms"
          )?.value.doubleValue;
          if (!Number.isFinite(sqlMs) || sqlMs < 0) invalidExport = true;
        }
        exportedHealth.push(status);
      }
      // Exporter is unavailable for the entire application smoke test.
      return new Response(null, { status: 503 });
    },
    modulesRoot: resolve("_fresh/server"),
    compatibilityDate: "2026-10-18",
    compatibilityFlags: ["nodejs_compat"],
    assets: {
      directory: resolve("_fresh/client"),
      routerConfig: { has_user_worker: true },
    },
    d1Databases: ["DB"],
    r2Buckets: ["DOCUMENTS", "FILES"],
    bindings: {
      CONTROL_TELEMETRY_API_KEY: canary,
      APP_ENV: "production",
      BETTER_AUTH_URL: "https://fakturomat.test",
      BETTER_AUTH_SECRET: "synthetic-worker-test-secret-at-least-32-characters",
      BANK_CREDENTIALS_ENCRYPTION_KEY: btoa("a".repeat(32)),
    },
  }));
  try {
    const db = await mf.getD1Database("DB");
    const checkHealth = async (status: number) => {
      const response = await mf.dispatchFetch(
        "https://fakturomat.test/health",
        {
          redirect: "manual",
        },
      );
      if (
        response.status !== status ||
        response.headers.get("content-type") !== "application/json" ||
        response.headers.get("cache-control") !== "no-store" ||
        response.headers.has("set-cookie") ||
        response.headers.has("location") ||
        await response.text() !==
          JSON.stringify({ status: status === 200 ? "ok" : "error" })
      ) throw new Error(`Worker health contract failed (expected ${status})`);
    };
    await checkHealth(503); // The D1 schema does not exist yet.
    const migrationsDirectory = new URL("../migrations/d1/", import.meta.url);
    const migrationFiles = Array.from(Deno.readDirSync(migrationsDirectory))
      .filter((entry) => entry.isFile && /^\d+_.*\.sql$/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    for (const file of migrationFiles) {
      const sql = await Deno.readTextFile(
        new URL(file, migrationsDirectory),
      );
      for (const statement of splitSql(sql)) await db.prepare(statement).run();
    }
    await checkHealth(200);
    const missing = await mf.dispatchFetch(
      `https://fakturomat.test${missingPath}`,
      { redirect: "manual" },
    );
    if (missing.status !== 404) throw new Error("Expected unknown route 404");
    await missing.body?.cancel();
    for (
      const path of [
        "/dashboard",
        "/templates",
        "/o/10000000-0000-4000-8000-000000000001/dashboard",
      ]
    ) {
      const response = await mf.dispatchFetch(
        `https://fakturomat.test${path}`,
        { redirect: "manual" },
      );
      if (
        response.status < 300 || response.status >= 400 ||
        !response.headers.get("location")?.endsWith("/login")
      ) {
        throw new Error(`Anonymous access protection failed: ${path}`);
      }
      await response.body?.cancel();
    }
    const id = crypto.randomUUID();
    const password = "worker-test-password";
    await db.batch([
      db.prepare(
        "INSERT INTO users(id,email,display_name,email_verified) VALUES (?,?,?,1)",
      ).bind(id, "worker@example.test", "Worker"),
      db.prepare(
        "INSERT INTO auth_accounts(id,account_id,provider_id,user_id,password) VALUES (?,?,?,?,?)",
      ).bind(
        crypto.randomUUID(),
        id,
        "credential",
        id,
        await hashPassword(password),
      ),
    ]);
    const page = await mf.dispatchFetch("https://fakturomat.test/login");
    const html = await page.text();
    if (page.status !== 200 || !html.includes("<form")) {
      throw new Error(
        `Worker login page failed (${page.status}): ${html.slice(0, 1000)}`,
      );
    }
    if (
      !/<\/form>[\s\S]*<a[^>]*href="\/login\/sso"[^>]*>\s*Přihlásit přes SSO\s*<\/a>/
        .test(html)
    ) {
      throw new Error("Missing independent SSO login link");
    }
    const startSso = await mf.dispatchFetch(
      "https://fakturomat.test/login/sso",
      { redirect: "manual" },
    );
    const target = new URL(startSso.headers.get("location")!);
    if (
      startSso.status !== 303 || target.origin !== "https://sso.caretsix.com" ||
      target.searchParams.get("code_challenge_method") !== "S256" ||
      !startSso.headers.get("set-cookie")?.includes("__Host-fakturomat.sso=")
    ) {
      throw new Error("Worker SSO redirect or browser transaction failed");
    }
    const tx = sso.authorize(target);
    sensitive.push(tx.code);
    const browser = startSso.headers.getSetCookie().find((c) =>
      c.startsWith("__Host-fakturomat.sso=")
    )!.split(";")[0];
    const callback = await mf.dispatchFetch(
      "https://fakturomat.test" + tx.path,
      {
        headers: { cookie: browser },
        redirect: "manual",
      },
    );
    const signed = callback.headers.getSetCookie().find((c) =>
      c.includes(".session_token=")
    );
    if (callback.status !== 303 || !signed) {
      throw new Error(
        `Worker SSO callback failed (HTTP ${callback.status}, exchanges ${sso.control.exchanges}, role checks ${sso.control.roleChecks})`,
      );
    }
    sensitive.push(sso.control.access, sso.control.refresh);
    const ssoHeaders = { cookie: signed.split(";")[0] };
    const existingOrg = crypto.randomUUID();
    await db.prepare(
      "INSERT INTO organizations(id,type,official_name,display_name) VALUES (?,'SRO','Existing','Existing')",
    ).bind(existingOrg).run();
    const emptyDashboard = await mf.dispatchFetch(
      "https://fakturomat.test/dashboard",
      { headers: ssoHeaders },
    );
    const emptyHtml = await emptyDashboard.text();
    if (
      emptyDashboard.status !== 200 ||
      !emptyHtml.includes('value="assign_self"') ||
      !emptyHtml.includes(`value="${existingOrg}"`)
    ) {
      throw new Error(
        "SSO admin cannot select an existing organization on the empty dashboard",
      );
    }
    const adminPage = await mf.dispatchFetch("https://fakturomat.test/users", {
      headers: ssoHeaders,
      redirect: "manual",
    });
    if (adminPage.status !== 200) {
      throw new Error("Worker SSO admin access failed");
    }
    if (!(await adminPage.text()).includes("Přiřadit si subjekty")) {
      throw new Error(
        "SSO admin cannot find self-assignment in user management",
      );
    }
    const csrfCookie = emptyDashboard.headers.getSetCookie().find((c) =>
      c.startsWith("fakturomat_csrf=")
    )!.split(";")[0];
    const assigned = await mf.dispatchFetch("https://fakturomat.test/users", {
      method: "POST",
      redirect: "manual",
      headers: {
        cookie: ssoHeaders.cookie + "; " + csrfCookie,
        origin: "https://fakturomat.test",
      },
      body: new URLSearchParams({
        action: "assign_self",
        organization_id: existingOrg,
        csrf_token: csrfCookie.split("=")[1],
      }),
    });
    if (
      assigned.status !== 303 ||
      !assigned.headers.get("location")?.endsWith(`/o/${existingOrg}/dashboard`)
    ) {
      throw new Error(
        "SSO self-assignment did not open the selected organization",
      );
    }
    sso.control.role.role = "user";
    sso.control.expireAccess = true;
    const demoted = await mf.dispatchFetch("https://fakturomat.test/users", {
      headers: ssoHeaders,
      redirect: "manual",
    });
    if (demoted.status !== 403 || sso.control.refreshes !== 1) {
      throw new Error(
        `Worker demotion check failed (HTTP ${demoted.status}, refreshes ${sso.control.refreshes})`,
      );
    }
    await demoted.body?.cancel();
    const response = await mf.dispatchFetch(
      "https://fakturomat.test/api/auth/sign-in/email",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://fakturomat.test",
          "cf-connecting-ip": "192.0.2.1",
        },
        body: JSON.stringify({ email: "worker@example.test", password }),
      },
    );
    if (response.status !== 200) {
      throw new Error(
        `Worker sign-in failed (${response.status}): ${await response.text()}`,
      );
    }
    const cookie = response.headers.get("set-cookie")!;
    const dashboard = await mf.dispatchFetch(
      "https://fakturomat.test/dashboard",
      { headers: { cookie }, redirect: "manual" },
    );
    if (![200, 302, 303].includes(dashboard.status)) {
      throw new Error(`Authenticated dashboard failed: ${dashboard.status}`);
    }
    await dashboard.body?.cancel();
    const org = crypto.randomUUID(),
      contact = crypto.randomUUID(),
      bank = crypto.randomUUID(),
      sequence = crypto.randomUUID(),
      invoice = crypto.randomUUID();
    await db.batch([
      db.prepare(
        "INSERT INTO organizations(id,type,official_name,display_name) VALUES (?,'SRO','Worker s.r.o.','Worker')",
      ).bind(org),
      db.prepare(
        "INSERT INTO organization_memberships(organization_id,user_id,role) VALUES (?,?,'OWNER')",
      ).bind(org, id),
      db.prepare(
        "INSERT INTO contacts(id,organization_id,type,name) VALUES (?,?,'COMPANY','Český odběratel')",
      ).bind(contact, org),
      db.prepare(
        "INSERT INTO bank_accounts(id,organization_id,name,account_number,bank_code,currency) VALUES (?,?,'Fio','123456789','2010','CZK')",
      ).bind(bank, org),
      db.prepare(
        "INSERT INTO invoice_number_sequences(id,organization_id,name) VALUES (?,?,'Výchozí')",
      ).bind(sequence, org),
      db.prepare(
        "INSERT INTO invoices(id,organization_id,contact_id,number_sequence_id,bank_account_id,invoice_template_id,issue_date,due_date,currency,subtotal,total) VALUES (?,?,?,?,?,'10000000-0000-4000-8000-000000000001','2026-10-18','2026-10-31','CZK',2000,2000)",
      ).bind(invoice, org, contact, sequence, bank),
      db.prepare(
        "INSERT INTO invoice_items(id,invoice_id,description,quantity,unit,unit_price,total,position) VALUES (?,?,'Příliš žluťoučký kůň','2','ks',1000,2000,1)",
      ).bind(crypto.randomUUID(), invoice),
    ]);
    const token = "a".repeat(43);
    const sessionCookies = response.headers.getSetCookie().map((value) =>
      value.split(";")[0]
    ).filter((value) =>
      !value.startsWith("fakturomat_csrf=")
    );
    const requestCookie = sessionCookies.join("; ") +
      `; fakturomat_csrf=${token}`;
    const postBankForm = (path: string, fields: Record<string, string>) =>
      mf.dispatchFetch(`https://fakturomat.test/o/${org}/${path}`, {
        method: "POST",
        headers: { cookie: requestCookie, origin: "https://fakturomat.test" },
        body: new URLSearchParams({ csrf_token: token, ...fields }),
        redirect: "manual",
      });
    const { triggers } = JSON.parse(
      await Deno.readTextFile("_fresh/server/wrangler.json"),
    );
    if (triggers?.crons?.join() !== "0 8,9 * * *") {
      throw new Error(
        "Production Worker build is missing the daily bank schedule",
      );
    }
    const checkScheduled = async (utc: string, expectedRequests: number) => {
      const before = fioRequests;
      const params = new URLSearchParams({
        cron: triggers.crons[0],
        time: String(Date.parse(utc)),
      });
      const result = await mf.dispatchFetch(
        `https://fakturomat.test/cdn-cgi/local/scheduled?${params}`,
      );
      if (
        (await result.text()) !== "ok" ||
        fioRequests - before !== expectedRequests
      ) {
        throw new Error(`Unexpected scheduled bank sync result at ${utc}`);
      }
    };
    const winterRun = "2026-11-30T09:00:00Z";
    await checkScheduled(winterRun, 0); // Account without a token.
    const connected = await postBankForm(
      `settings/bank-accounts/${bank}/connection`,
      { token: fioToken, enabled: "on" },
    );
    if (
      connected.status !== 303 ||
      !connected.headers.get("location")?.endsWith("?saved=1")
    ) throw new Error(`Worker Fio connection failed: ${connected.status}`);
    await connected.body?.cancel();
    await db.prepare(
      "UPDATE bank_connections SET status = 'DISABLED' WHERE bank_account_id = ?",
    ).bind(bank).run();
    await checkScheduled(winterRun, 0);
    await db.prepare(
      "UPDATE bank_connections SET status = 'CONFIGURED' WHERE bank_account_id = ?",
    ).bind(bank).run();
    await db.prepare("UPDATE bank_accounts SET is_active = 0 WHERE id = ?")
      .bind(bank).run();
    await checkScheduled(winterRun, 0);
    await db.prepare("UPDATE bank_accounts SET is_active = 1 WHERE id = ?")
      .bind(bank).run();
    await checkScheduled("2026-03-29T08:00:00Z", 1); // First day of summer time.
    await checkScheduled("2026-03-29T09:00:00Z", 0);
    await checkScheduled("2026-11-30T08:00:00Z", 0);
    const syncPeriod = {
      bank_account_id: bank,
      date_from: "2026-11-01",
      date_to: "2026-11-30",
    };
    const synced = await postBankForm("banking", syncPeriod);
    if (
      synced.status !== 303 ||
      !synced.headers.get("location")?.includes("synced=1&fetched=1&inserted=1")
    ) throw new Error(`Worker Fio transaction import failed: ${synced.status}`);
    await synced.body?.cancel();
    await checkScheduled(winterRun, 1);
    const movement = await db.prepare(
      "SELECT amount FROM bank_transactions WHERE bank_account_id = ? AND provider_transaction_id = ?",
    ).bind(bank, "12345").first<{ amount: number }>();
    if (movement?.amount !== -1210000) {
      throw new Error("Worker Fio transaction was not stored correctly");
    }
    const createdExpense = await mf.dispatchFetch(
      `https://fakturomat.test/o/${org}/expenses/new`,
      {
        method: "POST",
        headers: {
          cookie: requestCookie,
          origin: "https://fakturomat.test",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          csrf_token: token,
          document_type: "INVOICE",
          supplier_name: "Worker supplier",
          description: "Imported service",
          currency: "CZK",
          total_amount: "121.00",
          expense_accountNumber: "2114736912/2700",
          expense_variableSymbol: "000123",
          expense_constantSymbol: "0308",
          expense_specificSymbol: "000456",
          item_description: "Service item",
          item_quantity: "1",
          item_unit: "ks",
          item_unitPrice: "100.00",
          item_vatRate: "21",
          item_totalAmount: "121.00",
        }).toString(),
        redirect: "manual",
      },
    );
    const expenseLocation = createdExpense.headers.get("location");
    if (createdExpense.status !== 303 || !expenseLocation) {
      throw new Error(
        `Worker expense creation failed: ${createdExpense.status} ${await createdExpense
          .text()}`,
      );
    }
    await createdExpense.body?.cancel();
    // The statement was imported before the expense existed.
    for (const expected of [1, 0]) {
      const repeated = await postBankForm("banking", syncPeriod);
      const summary = new URL(
        repeated.headers.get("location") ?? "",
        "https://fakturomat.test",
      ).searchParams;
      if (
        repeated.status !== 303 || summary.get("inserted") !== "0" ||
        summary.get("auto_matched_expenses") !== String(expected)
      ) throw new Error("Worker expense matching after repeated sync failed");
      await repeated.body?.cancel();
    }
    const expensePath =
      new URL(expenseLocation, "https://fakturomat.test").pathname;
    for (const path of [expensePath, `${expensePath}/edit`]) {
      const rendered = await mf.dispatchFetch(
        `https://fakturomat.test${path}`,
        { headers: { cookie: requestCookie } },
      );
      const body = await rendered.text();
      if (
        rendered.status !== 200 || !body.includes("Service item") ||
        !body.includes("000123") || !body.includes("Doplnit z přílohy")
      ) {
        throw new Error(
          `Worker expense details render failed: ${rendered.status}`,
        );
      }
    }
    const issue = await mf.dispatchFetch(
      `https://fakturomat.test/o/${org}/invoices/${invoice}/issue`,
      {
        method: "POST",
        headers: {
          cookie: requestCookie,
          origin: "https://fakturomat.test",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf_token: token }).toString(),
        redirect: "manual",
      },
    );
    if (
      issue.status !== 303 ||
      !issue.headers.get("location")?.includes("issued=1")
    ) {
      throw new Error(
        `Worker PDF issuance failed: ${issue.status} ${
          issue.headers.get("location")
        } ${await issue.text()}`,
      );
    }
    await issue.body?.cancel();
    const pdf = await mf.dispatchFetch(
      `https://fakturomat.test/o/${org}/invoices/${invoice}/document.pdf`,
      { headers: { cookie: requestCookie } },
    );
    const pdfBytes = await pdf.arrayBuffer();
    if (
      pdf.status !== 200 ||
      pdf.headers.get("content-type") !== "application/pdf" ||
      pdfBytes.byteLength < 1000
    ) throw new Error("Worker PDF download failed");
    const buyer = crypto.randomUUID();
    await db.batch([
      db.prepare(
        "INSERT INTO organizations(id,type,official_name,display_name) VALUES (?,'SRO','Český odběratel','Odběratel')",
      ).bind(buyer),
      db.prepare(
        "INSERT INTO organization_memberships(organization_id,user_id,role) VALUES (?,?,'OWNER')",
      ).bind(buyer, id),
    ]);
    const upload = new FormData();
    upload.set("csrf_token", token);
    upload.set(
      "pdf",
      new File([pdfBytes], "faktura.pdf", { type: "application/pdf" }),
    );
    const multipart = new Response(upload);
    const extracted = await mf.dispatchFetch(
      `https://fakturomat.test/o/${buyer}/expenses/extract`,
      {
        method: "POST",
        headers: {
          cookie: requestCookie,
          origin: "https://fakturomat.test",
          "content-type": multipart.headers.get("content-type")!,
        },
        body: await multipart.arrayBuffer(),
      },
    );
    const imported = await extracted.json() as {
      source?: string;
      proof?: string;
      values?: { totalAmount: string };
      error?: string;
    };
    if (
      !extracted.ok || imported.source !== "isdoc" || !imported.proof ||
      imported.values?.totalAmount !== "0.20"
    ) {
      throw new Error(
        `Worker ISDOC import failed: ${extracted.status} ${
          imported.error ?? ""
        }`,
      );
    }
    const denied = await mf.dispatchFetch(
      `https://fakturomat.test/o/${org}/invoices/${invoice}/document.pdf`,
      { redirect: "manual" },
    );
    if (denied.status === 200) throw new Error("Anonymous PDF leak");
    await denied.body?.cancel();
    const deleteUrl =
      `https://fakturomat.test/o/${org}/invoices/${invoice}/delete`;
    const detail = await mf.dispatchFetch(
      `https://fakturomat.test/o/${org}/invoices/${invoice}`,
      { headers: { cookie: requestCookie } },
    );
    const detailHtml = await detail.text();
    if (
      detail.status !== 200 || !detailHtml.includes("Trvale smazat fakturu?") ||
      !detailHtml.includes("<dialog")
    ) throw new Error("Invoice deletion dialog is missing");
    for (
      const [form, expected] of [
        [{ csrf_token: "invalid", confirmed: "yes" }, 403],
        [{ csrf_token: token, confirmed: "no" }, 400],
      ] as const
    ) {
      const deniedDelete = await mf.dispatchFetch(deleteUrl, {
        method: "POST",
        headers: {
          cookie: requestCookie,
          origin: "https://fakturomat.test",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(form).toString(),
        redirect: "manual",
      });
      if (deniedDelete.status !== expected) {
        throw new Error(`Deletion guard failed: ${deniedDelete.status}`);
      }
      await deniedDelete.body?.cancel();
    }
    const originalNumber = await db.prepare(
      "SELECT number FROM invoices WHERE id = ?",
    ).bind(invoice).first<{ number: string }>();
    const documentKeys = await db.prepare(
      "SELECT storage_key FROM invoice_documents WHERE invoice_id = ?",
    ).bind(invoice).all<{ storage_key: string }>();
    const deleted = await mf.dispatchFetch(deleteUrl, {
      method: "POST",
      headers: {
        cookie: requestCookie,
        origin: "https://fakturomat.test",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf_token: token, confirmed: "yes" })
        .toString(),
      redirect: "manual",
    });
    if (
      deleted.status !== 303 ||
      !deleted.headers.get("location")?.endsWith("?deleted=1")
    ) {
      throw new Error(
        `Worker invoice deletion failed: ${deleted.status} ${
          deleted.headers.get("location")
        }`,
      );
    }
    await deleted.body?.cancel();
    if (
      await db.prepare("SELECT id FROM invoices WHERE id = ?").bind(invoice)
        .first()
    ) throw new Error("Deleted invoice remains in D1");
    const documentBucket = await mf.getR2Bucket("DOCUMENTS") as unknown as {
      head(key: string): Promise<unknown>;
    };
    for (const document of documentKeys.results) {
      if (await documentBucket.head(document.storage_key)) {
        throw new Error("Deleted invoice PDF remains in R2");
      }
    }
    // Reissue another invoice through the HTTP handler and verify exact number reuse.
    const replacementInvoice = crypto.randomUUID();
    await db.batch([
      db.prepare(
        "INSERT INTO invoices(id,organization_id,contact_id,number_sequence_id,bank_account_id,invoice_template_id,issue_date,due_date,currency,subtotal,total) VALUES (?,?,?,?,?,'10000000-0000-4000-8000-000000000001','2026-10-18','2026-10-31','CZK',2000,2000)",
      ).bind(replacementInvoice, org, contact, sequence, bank),
      db.prepare(
        "INSERT INTO invoice_items(id,invoice_id,description,quantity,unit,unit_price,total,position) VALUES (?,?,'Náhrada','2','ks',1000,2000,1)",
      ).bind(crypto.randomUUID(), replacementInvoice),
    ]);
    const reissued = await mf.dispatchFetch(
      `https://fakturomat.test/o/${org}/invoices/${replacementInvoice}/issue`,
      {
        method: "POST",
        headers: {
          cookie: requestCookie,
          origin: "https://fakturomat.test",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf_token: token }).toString(),
        redirect: "manual",
      },
    );
    if (
      reissued.status !== 303 ||
      !reissued.headers.get("location")?.endsWith("?issued=1")
    ) throw new Error("Worker reissuance failed");
    await reissued.body?.cancel();
    const reusedNumber = await db.prepare(
      "SELECT number FROM invoices WHERE id = ?",
    ).bind(replacementInvoice).first<{ number: string }>();
    if (!originalNumber || reusedNumber?.number !== originalNumber.number) {
      throw new Error("Released invoice number was not reused");
    }
    // Exercise the actual user-management page and creation flow in workerd.
    await db.prepare("UPDATE users SET is_admin = 1 WHERE id = ?").bind(id)
      .run();
    const fixture = Deno.args.indexOf("--browser-fixture");
    if (fixture >= 0) {
      // Optional isolated browser QA input; only synthetic test data.
      const form = await mf.dispatchFetch(
        "https://fakturomat.test/organizations/new",
        { headers: { cookie: requestCookie } },
      );
      if (form.status !== 200) throw new Error("Browser fixture failed");
      await Deno.writeTextFile(
        Deno.args[fixture + 1],
        JSON.stringify({
          html: await form.text(),
          csp: form.headers.get("content-security-policy"),
        }),
        { createNew: true, mode: 0o600 },
      );
    }
    const management = await mf.dispatchFetch("https://fakturomat.test/users", {
      headers: { cookie: requestCookie },
    });
    const managementHtml = await management.text();
    if (
      management.status !== 200 ||
      !managementHtml.includes("Správa uživatelů") ||
      !managementHtml.includes('name="organization_id"')
    ) {
      throw new Error("Worker user management rendering failed");
    }
    const newUser = await mf.dispatchFetch("https://fakturomat.test/users", {
      method: "POST",
      headers: {
        cookie: requestCookie,
        origin: "https://fakturomat.test",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        csrf_token: token,
        email: "member@example.test",
        display_name: "Member",
        password: "member-test-password",
        active: "1",
        organization_id: org,
      }).toString(),
      redirect: "manual",
    });
    if (newUser.status !== 303) {
      throw new Error(
        `Worker user creation failed: ${newUser.status} ${await newUser
          .text()}`,
      );
    }
    await newUser.body?.cancel();
    const memberLogin = await mf.dispatchFetch(
      "https://fakturomat.test/api/auth/sign-in/email",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://fakturomat.test",
          "cf-connecting-ip": "192.0.2.2",
        },
        body: JSON.stringify({
          email: "member@example.test",
          password: "member-test-password",
        }),
      },
    );
    if (memberLogin.status !== 200) {
      throw new Error("Created user cannot sign in");
    }
    const memberCookie = memberLogin.headers.getSetCookie().map((value) =>
      value.split(";")[0]
    ).join("; ");
    await memberLogin.body?.cancel();
    const memberDashboard = await mf.dispatchFetch(
      `https://fakturomat.test/o/${org}/dashboard`,
      { headers: { cookie: memberCookie } },
    );
    if (memberDashboard.status !== 200) {
      throw new Error("Assigned organization is inaccessible");
    }
    const memberHtml = await memberDashboard.text();
    if (
      memberHtml.includes('href="/users"') ||
      memberHtml.includes('href="/organizations/new"')
    ) throw new Error("Admin navigation leaked to member");
    for (const path of ["/users", "/organizations/new"]) {
      const forbidden = await mf.dispatchFetch(
        `https://fakturomat.test${path}`,
        { headers: { cookie: memberCookie }, redirect: "manual" },
      );
      if (forbidden.status !== 403) {
        throw new Error(`Member accessed admin page: ${path}`);
      }
      await forbidden.body?.cancel();
    }
    const bucket = await mf.getR2Bucket("DOCUMENTS") as unknown as {
      put(
        key: string,
        value: string,
        options: { onlyIf: { etagDoesNotMatch: string } },
      ): Promise<unknown>;
      get(key: string): Promise<{ text(): Promise<string> } | null>;
    };
    await bucket.put("check.pdf", "%PDF-test", {
      onlyIf: { etagDoesNotMatch: "*" },
    });
    const duplicate = await bucket.put("check.pdf", "overwritten", {
      onlyIf: { etagDoesNotMatch: "*" },
    });
    if (
      duplicate !== null ||
      await (await bucket.get("check.pdf"))?.text() !== "%PDF-test"
    ) throw new Error("R2 conditional put failed");
    // Fail a route inside Fresh, which converts the exception to an HTTP 500.
    // The test database is isolated and disposed immediately afterwards.
    await db.prepare(
      "ALTER TABLE organizations RENAME TO unavailable_organizations",
    ).run();
    const broken = await mf.dispatchFetch("https://fakturomat.test/dashboard", {
      headers: { cookie: requestCookie },
      redirect: "manual",
    });
    if (broken.status !== 500) throw new Error("Expected Fresh error response");
    await broken.body?.cancel();
    await Promise.race([
      Promise.all([exceptionExport.promise, missingExport.promise]),
      new Promise<never>((_, reject) =>
        AbortSignal.timeout(4000).addEventListener(
          "abort",
          () =>
            reject(
              new Error("Missing Fresh 500 exception or unmatched 404 span"),
            ),
        )
      ),
    ]);
    if (
      invalidExport || !exportedHealth.includes(200) ||
      !exportedHealth.includes(503)
    ) {
      throw new Error(
        `Worker OTLP export contract failed: invalid=${invalidExport} status=${
          exportedHealth.join(",")
        }`,
      );
    }
    console.log(
      "Worker smoke passed: real workerd, D1 schema, scrypt and CaretSix SSO logins, live roles, SSR, invoice issuance with embedded fonts, authenticated PDF download, invoice deletion and number reuse, and conditional R2 writes.",
    );
  } finally {
    await mf.dispose();
  }
}
