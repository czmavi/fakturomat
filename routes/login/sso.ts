import { define } from "@/utils.ts";
import { startSso } from "@/services/sso/login.ts";

export const handler = define.handlers({ GET: () => startSso() });
