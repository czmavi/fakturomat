import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
import { defineConfig } from "vite";
import { fresh } from "@fresh/plugin-vite";
import tailwindcss from "@tailwindcss/vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { registerConfigHooks } from "@cloudflare/config";
import { readFileSync } from "node:fs";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { Buffer } from "node:buffer";
import { wrangler } from "./cloudflare.config.ts";

const freshPlugins = fresh();
for (const plugin of freshPlugins) {
  if (plugin.name === "deno" && typeof plugin.resolveId === "function") {
    // Rolldown omits import attributes for ordinary imports. Fresh expects a map.
    const resolve = plugin.resolveId;
    plugin.resolveId = function (id, importer, options) {
      return resolve.call(this, id, importer, {
        ...options,
        attributes: options.attributes ?? {},
      });
    };
  }
}

export default defineConfig({
  environments: { ssr: { build: { sourcemap: true } } },
  plugins: [
    {
      name: "invoice-pdf-fonts",
      enforce: "pre",
      load(id) {
        if (!id.endsWith("/services/pdf/font_bytes.ts")) return;
        const fonts = ["DejaVuSans.ttf", "DejaVuSans-Bold.ttf"].map((name) =>
          Buffer.from(
            readFileSync(require.resolve(`dejavu-fonts-ttf/ttf/${name}`)),
          ).toString("base64")
        );
        return `const fonts = ${
          JSON.stringify(fonts)
        }; export async function fontBytes(bold) { return Uint8Array.from(atob(fonts[bold ? 1 : 0]), c => c.charCodeAt(0)); }`;
      },
    },
    freshPlugins,
    tailwindcss(),
    cloudflare({
      viteEnvironment: { name: "ssr" },
      types: { generate: false },
    }),
    {
      name: "fresh-wrangler-output",
      configResolved() {
        // Deno treats CommonJS JSON imports as JS while Cloudflare's config hooks are active.
        const unregister = registerConfigHooks();
        unregister();
      },
      // Keep the tested Fresh artifact layout for Wrangler dev and GitHub Actions.
      buildApp: {
        order: "post",
        async handler({ environments }) {
          for (
            const [source, target] of [
              [environments.client.config.build.outDir, "_fresh/client"],
              [environments.ssr.config.build.outDir, "_fresh/server"],
            ]
          ) {
            if (resolve(source) === resolve(target)) continue;
            await rm(target, { recursive: true, force: true });
            await cp(source, target, { recursive: true });
          }
          const config = {
            ...wrangler,
            main: "index.mjs",
            no_bundle: true,
            upload_source_maps: true,
            rules: [{ type: "ESModule", globs: ["**/*.js", "**/*.mjs"] }],
            assets: { directory: "../client" },
            d1_databases: wrangler.d1_databases?.map((db) => ({
              ...db,
              migrations_dir: db.migrations_dir &&
                relative("_fresh/server", db.migrations_dir),
            })),
          };
          await writeFile(
            "_fresh/server/wrangler.json",
            JSON.stringify(config),
          );
          await writeFile(
            "_fresh/client/.assetsignore",
            "wrangler.json\n.dev.vars\n",
          );
          await mkdir(".wrangler/deploy", { recursive: true });
          await writeFile(
            ".wrangler/deploy/config.json",
            JSON.stringify({
              configPath: "../../_fresh/server/wrangler.json",
            }),
          );
        },
      },
    },
  ],
});
