import { resolve } from "node:path";
import { experimental_readRawConfig } from "wrangler";

// Vite v2 builds the Worker. Wrangler remains the source of deployment settings.
export const { rawConfig: wrangler } = experimental_readRawConfig(
  { config: "wrangler.jsonc" },
  { useRedirectIfAvailable: false },
);
if (!wrangler.main || !wrangler.name || !wrangler.compatibility_date) {
  throw new Error("Missing Worker entrypoint, name or compatibility date");
}

export default {
  worker: {
    name: wrangler.name,
    compatibilityDate: wrangler.compatibility_date,
    compatibilityFlags: wrangler.compatibility_flags,
    entrypoint: resolve(wrangler.main),
  },
};
