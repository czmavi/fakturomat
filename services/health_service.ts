import { runtime } from "@/config/runtime.ts";
import {
  type HealthProbes,
  type HealthResult,
  recordHealthCheck,
} from "@/services/request_telemetry.ts";

export const HEALTH_TIMEOUT_MS = 5000;

export async function healthResponse(): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dbCheck: Promise<void> | undefined;
  const started = performance.now();
  const checks: HealthProbes = {
    DB: { status: "pending" },
    DOCUMENTS: { status: "pending" },
    FILES: { status: "pending" },
  };
  let result: HealthResult = "dependency_error";
  async function probe(name: keyof HealthProbes, run: () => Promise<unknown>) {
    const check = checks[name];
    check.startedAt = performance.now();
    try {
      await run();
      check.status = "ok";
    } catch {
      check.status = "error";
      throw new Error("Health dependency failed");
    } finally {
      check.finishedAt = performance.now();
    }
  }
  try {
    const { DB, DOCUMENTS, FILES } = runtime();
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        result = "timeout";
        reject(new Error("Health timeout"));
      }, HEALTH_TIMEOUT_MS);
    });
    dbCheck = probe("DB", async () => {
      const { results, success, meta } = await DB.prepare(
        "SELECT revision FROM _write_epoch WHERE id = 1",
      ).all<{ revision: number }>();
      checks.DB.meta = meta;
      if (!success || !Number.isSafeInteger(results[0]?.revision)) {
        throw new Error("Database is not ready");
      }
    });
    await Promise.race([
      deadline,
      Promise.all([
        dbCheck,
        // A missing probe object is normal. HEAD checks access without reading a body.
        probe("DOCUMENTS", () => DOCUMENTS.head("__health_probe__")),
        probe("FILES", () => FILES.head("__health_probe__")),
      ]),
    ]);
    result = "ok";
    return response(true);
  } catch {
    // Never log raw dependency errors: they can contain infrastructure secrets.
    console.warn("Healthcheck failed", {
      reason: result,
      elapsedMs: Math.round(performance.now() - started),
      checks: {
        DB: checks.DB.status,
        DOCUMENTS: checks.DOCUMENTS.status,
        FILES: checks.FILES.status,
      },
    });
    return response(false);
  } finally {
    clearTimeout(timer);
    recordHealthCheck(result, checks, dbCheck);
  }
}

function response(healthy: boolean): Response {
  return new Response(JSON.stringify({ status: healthy ? "ok" : "error" }), {
    status: healthy ? 200 : 503,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}
