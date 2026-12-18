import { App, csrf } from "fresh";
import { mock } from "node:test";
import type { State } from "@/utils.ts";
import { withRuntime } from "@/config/runtime.ts";
import { createHttpTracer } from "@/services/request_telemetry.ts";
import { requestContextMiddleware } from "@/services/request_context_middleware.ts";
import { handler } from "@/routes/health.ts";
import organizationScope from "@/routes/o/[organizationId]/_middleware.ts";
import templateScope from "@/routes/templates/_middleware.ts";
import {
  HEALTH_TIMEOUT_MS,
  healthResponse,
} from "@/services/health_service.ts";
import { assert, testRuntime } from "./d1_test_helper.ts";

function appHandler() {
  const app = new App<State>();
  app.use(csrf());
  app.use(requestContextMiddleware);
  app.get("/health", handler.GET);
  app.get(
    "/o/:organizationId/dashboard",
    organizationScope,
    () => new Response("private"),
  );
  app.get("/templates", templateScope, () => new Response("private"));
  app.get("/health/private", templateScope, () => new Response("private"));
  return app.handler();
}
async function check(response: Response, status: number) {
  assert(response.status === status);
  assert(response.headers.get("content-type") === "application/json");
  assert(response.headers.get("cache-control") === "no-store");
  assert(!response.headers.has("set-cookie"));
  assert(!response.headers.has("location"));
  assert(
    await response.text() ===
      JSON.stringify({ status: status === 200 ? "ok" : "error" }),
  );
}
function startHealthTrace(env: ReturnType<typeof testRuntime>) {
  const bodies: string[] = [];
  const trace = createHttpTracer((_url, init) => {
    bodies.push(String(init?.body));
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  const pending: Promise<void>[] = [];
  const request = new Request("https://fakturomat.test/health");
  const response = trace(request, "test-key", {
    waitUntil: (p) => pending.push(p),
  }, () => withRuntime(env, healthResponse));
  return { response, pending, bodies };
}
function readHealthSpan(body: string) {
  assert(!body.includes("secret infrastructure detail"));
  const span = JSON.parse(body).resourceSpans[0].scopeSpans[0].spans[0];
  const attrs: Record<string, string | number> = {};
  for (const { key, value } of span.attributes) {
    attrs[key] = value.stringValue ?? value.intValue ?? value.doubleValue;
  }
  return { span, attrs };
}
async function tracedHealth(
  env: ReturnType<typeof testRuntime>,
  status: number,
) {
  const { response, pending, bodies } = startHealthTrace(env);
  await check(await response, status);
  await Promise.all(pending);
  assert(bodies.length === 1);
  return readHealthSpan(bodies[0]).attrs;
}
Deno.test("GET /health is public, uncached, ignores cookies and does not write", async () => {
  const env = testRuntime();
  // Health must work even without auth configuration.
  env.BETTER_AUTH_SECRET = "";
  env.BETTER_AUTH_URL = "invalid";
  const fetch = appHandler();
  const before = env.DB.sqlite.prepare("SELECT total_changes() AS n").get()?.n;
  try {
    for (
      const headers of [
        new Headers(),
        new Headers({ cookie: "fakturomat.session_token=invalid" }),
      ]
    ) {
      await check(
        await withRuntime(
          env,
          () =>
            fetch(new Request("https://fakturomat.test/health", { headers })),
        ),
        200,
      );
    }
    assert(
      env.DB.sqlite.prepare("SELECT total_changes() AS n").get()?.n === before,
    );
    assert(env.DOCUMENTS.objects.size === 0 && env.FILES.objects.size === 0);
  } finally {
    env.DB.sqlite.close();
  }
});
Deno.test("health failure is generic even when database throws sensitive details", async () => {
  const env = testRuntime();
  env.DB.prepare = () => {
    throw new Error("secret database detail");
  };
  try {
    await check(
      await withRuntime(
        env,
        () => appHandler()(new Request("https://fakturomat.test/health")),
      ),
      503,
    );
  } finally {
    env.DB.sqlite.close();
  }
});
Deno.test("health rejects an uninitialized schema", async () => {
  const env = testRuntime();
  env.DB.sqlite.exec("DELETE FROM _write_epoch");
  try {
    await check(await withRuntime(env, healthResponse), 503);
  } finally {
    env.DB.sqlite.close();
  }
});
Deno.test("health allows a dependency to take more than three seconds", async () => {
  const env = testRuntime();
  env.FILES.head = async () => {
    await new Promise((resolve) => setTimeout(resolve, 3100));
    return null;
  };
  try {
    const attrs = await tracedHealth(env, 200);
    assert(attrs["health.result"] === "ok");
    for (const binding of ["db", "documents", "files"]) {
      assert(attrs[`health.${binding}.status`] === "ok");
      assert(Number(attrs[`health.${binding}.duration_ms`]) >= 0);
    }
    assert(Number(attrs["health.files.duration_ms"]) >= 3000);
  } finally {
    env.DB.sqlite.close();
  }
});
for (const outcome of ["ok", "error", "pending"] as const) {
  Deno.test(`health keeps the 503 and reports the late D1 result (${outcome}) in the same trace`, async () => {
    const env = testRuntime();
    const release = Promise.withResolvers<void>();
    let queries = 0;
    const prepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (sql) => {
      const statement = prepare(sql);
      const all = statement.all;
      statement.all = async <T>() => {
        queries++;
        await release.promise;
        const result = await all<T>();
        result.meta = {
          timings: { sql_duration_ms: 0.125 },
          duration: 1,
          total_attempts: 2,
          served_by_colo: "PRG",
        };
        return result;
      };
      return statement;
    };
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
    try {
      mock.method(performance, "now", () => Date.now() - 100_000);
      const { response, pending, bodies } = startHealthTrace(env);
      mock.timers.tick(5000);
      await check(await response, 503);
      assert(pending.length === 1 && bodies.length === 1);
      const root = readHealthSpan(bodies[0]);
      assert(root.attrs["health.result"] === "timeout");
      assert(root.attrs["health.db.status"] === "pending");
      assert(root.attrs["health.db.duration_ms"] === "5000");
      assert(root.attrs["health.db.sql_duration_ms"] === undefined);
      mock.timers.tick(outcome === "pending" ? 25_000 : 400);
      if (outcome === "ok") release.resolve();
      if (outcome === "error") {
        release.reject(new Error("secret infrastructure detail"));
      }
      await Promise.all(pending);
      assert(queries === 1);
      const late = readHealthSpan(bodies[1]);
      assert(late.span.traceId === root.span.traceId);
      assert(late.span.parentSpanId === root.span.spanId);
      assert(late.span.spanId !== root.span.spanId);
      assert(late.span.name === "health.db.after_timeout");
      assert(late.span.status.code === (outcome === "ok" ? 1 : 2));
      assert(late.attrs["health.db.status"] === outcome);
      assert(
        late.attrs["health.db.duration_ms"] ===
          (outcome === "pending" ? "30000" : "5400"),
      );
      if (outcome === "ok") {
        assert(late.attrs["health.db.sql_duration_ms"] === 0.125);
        assert(late.attrs["health.db.total_attempts"] === "2");
        assert(late.attrs["health.db.served_by_colo"] === "PRG");
      }
    } finally {
      mock.restoreAll();
      mock.timers.reset();
      env.DB.sqlite.close();
    }
  });
}
Deno.test("health logs the failed binding without sensitive error details", async () => {
  const env = testRuntime();
  const logs: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    logs.push(args);
  };
  env.FILES.head = () => {
    throw new Error("secret infrastructure detail");
  };
  env.DOCUMENTS.head = () => new Promise(() => {});
  try {
    const attrs = await tracedHealth(env, 503);
    assert(attrs["health.result"] === "dependency_error");
    assert(attrs["health.files.status"] === "error");
    assert(attrs["health.documents.status"] === "pending");
    assert(logs.length === 1);
    const diagnostic = logs[0][1] as {
      reason: string;
      checks: Record<string, string>;
    };
    assert(diagnostic.reason === "dependency_error");
    assert(diagnostic.checks.FILES === "error");
    assert(!JSON.stringify(logs).includes("secret infrastructure detail"));
  } finally {
    console.warn = warn;
    env.DB.sqlite.close();
  }
});
for (const binding of ["DOCUMENTS", "FILES"] as const) {
  Deno.test(`health fails when ${binding} is unavailable`, async () => {
    const env = testRuntime();
    env[binding].head = () =>
      Promise.reject(new Error("private infrastructure detail"));
    try {
      await check(await withRuntime(env, healthResponse), 503);
    } finally {
      env.DB.sqlite.close();
    }
  });
}
Deno.test("health returns 503 within a short deadline for a stalled dependency", async () => {
  const env = testRuntime();
  env.DOCUMENTS.head = () => new Promise(() => {});
  const started = performance.now();
  try {
    const attrs = await tracedHealth(env, 503);
    assert(performance.now() - started < HEALTH_TIMEOUT_MS + 1000);
    assert(attrs["health.result"] === "timeout");
    assert(attrs["health.documents.status"] === "pending");
    assert(
      Number(attrs["health.documents.duration_ms"]) >= HEALTH_TIMEOUT_MS - 50,
    );
    assert(attrs["health.db.status"] === "ok");
    assert(attrs["health.files.status"] === "ok");
  } finally {
    env.DB.sqlite.close();
  }
});
Deno.test("organization, templates and health subpaths remain protected without authentication", async () => {
  const env = testRuntime();
  const fetch = appHandler();
  try {
    for (
      const path of [
        "/o/10000000-0000-4000-8000-000000000001/dashboard",
        "/templates",
        "/health/private",
      ]
    ) {
      const response = await withRuntime(
        env,
        () => fetch(new Request(`https://fakturomat.test${path}`)),
      );
      assert(response.status >= 300 && response.status < 400);
      assert(response.headers.get("location") === "/login");
      await response.body?.cancel();
    }
  } finally {
    env.DB.sqlite.close();
  }
});
