/**
 * The component book's own tests, apart from `pnpm test`: every story rendered and played in headless Chromium with
 * an accessibility check, and a check that every component has a story. `pnpm test:stories`.
 */
import { fileURLToPath } from "node:url";
import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    maxWorkers: 1,
    projects: [
      {
        plugins: [storybookTest({ configDir: fileURLToPath(new URL(".storybook", import.meta.url)) })],
        // As in vite.config.ts: the shared packages ask node:crypto for sha256 alone.
        resolve: { alias: { "node:crypto": fileURLToPath(new URL("./src/lib/private/node-crypto.ts", import.meta.url)) } },
        test: {
          name: "stories",
          browser: {
            enabled: true, headless: true, api: { host: "localhost", port: 6100 },
            // Still pictures, so that a check never reads a half-faded page.
            provider: playwright({ contextOptions: { reducedMotion: "reduce" } }),
            instances: [{ browser: "chromium", viewport: { width: 1440, height: 900 } }],
          },
        },
      },
      { test: { name: "coverage", environment: "node", include: [".storybook/every-component.check.ts"] } },
    ],
  },
});
