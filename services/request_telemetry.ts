import { AsyncLocalStorage } from "node:async_hooks";
import type { D1Result } from "@/config/runtime.ts";

const endpoint = "https://controlpanel.caretsix.com/v1/traces";
// Leave room for the rest of the span in the collector's payload budget.
export const MAX_TRACE_PATH_LENGTH = 8192;
// Reserve time for the final export within the Worker's 30 s waitUntil window.
const DB_FOLLOWUP_MS = 25_000;
type SpanAttribute = {
  key: string;
  value: { stringValue: string } | { intValue: string } | {
    doubleValue: number;
  };
};
export type HealthResult = "ok" | "timeout" | "dependency_error";
interface HealthProbe {
  status: "pending" | "ok" | "error";
  startedAt?: number;
  finishedAt?: number;
}
export interface HealthProbes {
  DB: HealthProbe & { meta?: D1Result["meta"] };
  DOCUMENTS: HealthProbe;
  FILES: HealthProbe;
}
interface RequestTrace {
  exception: boolean;
  route?: string;
  healthAttributes?: SpanAttribute[];
  pendingDb?: { done: Promise<void>; probe: HealthProbes["DB"]; start: number };
}
const current = new AsyncLocalStorage<RequestTrace>();

function probeAttributes(probes: Partial<HealthProbes>) {
  const now = performance.now();
  const attributes: SpanAttribute[] = [];
  for (const [binding, probe] of Object.entries(probes)) {
    const prefix = "health." + binding.toLowerCase();
    attributes.push({
      key: prefix + ".status",
      value: {
        stringValue: probe.startedAt === undefined
          ? "not_started"
          : probe.status,
      },
    });
    if (probe.startedAt !== undefined) {
      const duration = Math.round((probe.finishedAt ?? now) - probe.startedAt);
      attributes.push({
        key: prefix + ".duration_ms",
        value: { intValue: String(duration) },
      });
    }
  }
  const meta = probes.DB?.meta;
  const sqlMs = meta?.timings?.sql_duration_ms ?? meta?.duration;
  if (typeof sqlMs === "number" && Number.isFinite(sqlMs) && sqlMs >= 0) {
    attributes.push({
      key: "health.db.sql_duration_ms",
      value: { doubleValue: sqlMs },
    });
  }
  const attempts = meta?.total_attempts;
  if (
    attempts !== undefined && Number.isSafeInteger(attempts) && attempts > 0
  ) {
    attributes.push({
      key: "health.db.total_attempts",
      value: { intValue: String(attempts) },
    });
  }
  const colo = meta?.served_by_colo;
  if (typeof colo === "string" && /^[A-Z]{3}$/.test(colo)) {
    attributes.push({
      key: "health.db.served_by_colo",
      value: { stringValue: colo },
    });
  }
  return attributes;
}

export function recordHealthCheck(
  result: HealthResult,
  probes: HealthProbes,
  dbCheck?: Promise<void>,
) {
  const state = current.getStore();
  if (!state) return;
  // The HTTP span describes the decision at the deadline, even if D1 finishes later.
  state.healthAttributes = [
    { key: "health.result", value: { stringValue: result } },
    ...probeAttributes(probes),
  ];
  const db = probes.DB;
  if (
    result === "timeout" && db.status === "pending" && dbCheck &&
    db.startedAt !== undefined
  ) {
    state.pendingDb = {
      done: dbCheck,
      probe: db,
      start: Date.now() - Math.round(performance.now() - db.startedAt),
    };
  }
}

// Pass only Fresh's registered route pattern, never the request pathname.
export function recordRequestRoute(route: string | null) {
  const state = current.getStore();
  if (state && route?.startsWith("/")) state.route = route;
}
const methods = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "CONNECT",
  "TRACE",
]);
const nano = (ms: number) => String(ms) + "000000";
function id(bytes: number) {
  return crypto.getRandomValues(new Uint8Array(bytes)).toHex();
}

// Fresh may render a thrown exception into an HTTP response inside server.fetch.
export function recordRequestException() {
  const state = current.getStore();
  if (state) state.exception = true;
}

// No cross-request queue: Workers I/O belongs to the originating request.
// Send only the pathname from the request target, excluding its query and fragment.
export function createHttpTracer(send: typeof fetch = fetch) {
  let times: number[] = [], blockedUntil = 0;
  async function exportTrace(
    key: string,
    method: string,
    start: number,
    status: number | undefined,
    { exception, route, healthAttributes, pendingDb }: RequestTrace,
    request: Request,
  ) {
    const end = nano(Math.max(start, Date.now()));
    const url = new URL(request.url);
    const failed = exception || (status !== undefined && status >= 400);
    // Fresh can raise an exception for an unknown route. Control alerts on
    // either ERROR or an exception event, so keep only the HTTP details here.
    const unmatched404 = status === 404 && !route;
    const attributes: SpanAttribute[] = [
      { key: "http.request.method", value: { stringValue: method } },
    ];
    if (failed) {
      attributes.push({
        key: "url.path",
        value: { stringValue: url.pathname.slice(0, MAX_TRACE_PATH_LENGTH) },
      });
    }
    if (route) {
      attributes.push(
        { key: "http.route", value: { stringValue: route } },
        {
          key: "url.full",
          value: { stringValue: url.origin + route },
        },
      );
    }
    if (status !== undefined) {
      attributes.push({
        key: "http.response.status_code",
        value: { intValue: String(status) },
      });
    }
    if (healthAttributes) attributes.push(...healthAttributes);
    const span = {
      traceId: id(16),
      spanId: id(8),
      name: route ? method + " " + route : method,
      kind: 2,
      startTimeUnixNano: nano(start),
      endTimeUnixNano: end,
      attributes,
      status: { code: failed && !unmatched404 ? 2 : 0 },
      events: exception && !unmatched404
        ? [{
          name: "exception",
          timeUnixNano: end,
          attributes: [{
            key: "exception.type",
            value: { stringValue: "Error" },
          }],
        }]
        : [],
    };
    const root = sendSpan(key, span);
    if (!pendingDb) return root;
    // Keep observing the original query even if the HTTP span export fails.
    await Promise.allSettled([root, exportLateDb(key, span, pendingDb)]);
  }

  async function exportLateDb(
    key: string,
    parent: { traceId: string; spanId: string },
    { done, probe, start }: NonNullable<RequestTrace["pendingDb"]>,
  ) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        done,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, DB_FOLLOWUP_MS);
        }),
      ]);
    } catch {
      // The probe already recorded a sanitized error status.
    } finally {
      clearTimeout(timer);
    }
    await sendSpan(key, {
      traceId: parent.traceId,
      parentSpanId: parent.spanId,
      spanId: id(8),
      name: "health.db.after_timeout",
      kind: 3,
      startTimeUnixNano: nano(start),
      endTimeUnixNano: nano(Math.max(start, Date.now())),
      attributes: probeAttributes({ DB: probe }),
      status: { code: probe.status === "ok" ? 1 : 2 },
    });
  }

  async function sendSpan(key: string, span: object) {
    const now = Date.now();
    if (now < blockedUntil) return;
    times = times.filter((time) => time > now - 60000);
    if (times.length >= 2000) return;
    times.push(now);
    const response = await send(endpoint, {
      method: "POST",
      redirect: "manual",
      credentials: "omit",
      signal: AbortSignal.timeout(3000),
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + key,
      },
      body: JSON.stringify({
        resourceSpans: [{
          resource: {
            attributes: [{
              key: "service.name",
              value: { stringValue: "fakturomat" },
            }],
          },
          scopeSpans: [{ scope: { name: "fakturomat.http" }, spans: [span] }],
        }],
      }),
    });
    if (response.status === 429) {
      blockedUntil = Date.now() +
        Math.max(60, Number(response.headers.get("retry-after")) || 0) * 1000;
    }
    await response.body?.cancel();
  }
  return async function trace(
    request: Request,
    key: unknown,
    ctx: { waitUntil(promise: Promise<void>): void },
    handle: () => Promise<Response>,
  ) {
    if (typeof key !== "string" || !key) return handle();
    const start = Date.now(), state = { exception: false };
    let status: number | undefined;
    try {
      const response = await current.run(state, handle);
      status = response.status;
      return response;
    } catch (error) {
      state.exception = true;
      throw error;
    } finally {
      const method = methods.has(request.method) ? request.method : "_OTHER";
      ctx.waitUntil(
        exportTrace(key, method, start, status, state, request).catch(() => {}),
      );
    }
  };
}
export const traceHttp = createHttpTracer();
