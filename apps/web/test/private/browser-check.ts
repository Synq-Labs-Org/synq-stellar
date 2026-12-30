/**
 * A real browser: the built bundle under the app's own page security policy, in headless Chrome. It reads no network but
 * its own files.
 *
 *   node apps/web/test/private/browser-check.ts        (needs Chrome)
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build, createServer, preview } from "vite";
import { devPageSecurityHeaders, PAGE_SECURITY_HEADERS } from "../../../../packages/schemas/src/security-headers.ts";
import { privateArtifacts } from "../../private-artifacts.ts";

const here = fileURLToPath(new URL("./browser/", import.meta.url));
const out = mkdtempSync(join(tmpdir(), "private-check-"));
const port = Number(process.env.WEB_PORT ?? 5317);
const config = {
  configFile: false as const, root: here, logLevel: "warn" as const, plugins: [privateArtifacts(PAGE_SECURITY_HEADERS)],
  resolve: { alias: { "node:crypto": fileURLToPath(new URL("../../src/lib/private/node-crypto.ts", import.meta.url)) } },
  worker: { format: "es" as const },
  build: { outDir: out, emptyOutDir: true, assetsInlineLimit: 0 },
  preview: { port, strictPort: true, host: "localhost", headers: PAGE_SECURITY_HEADERS },
};

/** Loads the page from `server` and returns what it found, asserting that nothing broke the policy. */
async function visit(label: string): Promise<void> {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("404")) errors.push(m.text()); });
  await page.goto(`http://localhost:${port}/`);
  await page.waitForFunction(() => "result" in window, undefined, { timeout: 60_000 });
  const found = await page.evaluate(() => (window as unknown as { result: Promise<Record<string, unknown>> }).result);
  console.log(label, JSON.stringify(found), errors.length ? errors : "");
  assert.deepEqual(found.violations, []);
  assert.equal(found.kept, true);
  assert.equal(found.gone, true);
  assert.equal(found.client, "ABSENT");
  assert.equal(typeof found.secondProofMs, "number");
  await page.close();
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  await build(config);
  const built = await preview(config);
  await visit("built").finally(() => built.close());
  const dev = await createServer({ ...config, plugins: [privateArtifacts(devPageSecurityHeaders(port))], server: { port, strictPort: true, host: "localhost", headers: devPageSecurityHeaders(port) } });
  await dev.listen();
  await visit("dev").finally(() => dev.close());
  console.log("ok  the worker loads and proves under the page security policy, built and in development");
} finally {
  await browser.close();
  rmSync(out, { recursive: true, force: true });
}
