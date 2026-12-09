import { define } from "@/utils.ts";
import { finishSso } from "@/services/sso/login.ts";

export const handler = define.handlers({ GET: (ctx) => finishSso(ctx.req) });
