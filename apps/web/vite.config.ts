import { devPageSecurityHeaders, PAGE_SECURITY_HEADERS } from "@sync-stellar/schemas/headers";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { privateArtifacts } from "./private-artifacts.ts";

/** The API stays same origin: the dev and preview servers forward to it and keep the browser's Origin header. */
const target = process.env.API_URL ?? "http://127.0.0.1:8787";
const proxy = Object.fromEntries(["/v1", "/healthz", "/readyz", "/.well-known"].map((path) => [path, { target, changeOrigin: false }]));
const port = Number(process.env.WEB_PORT ?? 5173);

export default defineConfig({
  plugins: [react(), privateArtifacts(devPageSecurityHeaders(port))],
  // The shared packages ask node:crypto for sha256 alone.
  resolve: { alias: { "node:crypto": fileURLToPath(new URL("./src/lib/private/node-crypto.ts", import.meta.url)) } },
  worker: { format: "es" },
  // Keep every image and font as a file from 'self' rather than inlining small assets as data: URIs.
  build: { assetsInlineLimit: 0 },
  server: { headers: devPageSecurityHeaders(port), host: "localhost", port, strictPort: true, proxy },
  preview: { headers: PAGE_SECURITY_HEADERS, host: "localhost", port, strictPort: true, proxy },
});
