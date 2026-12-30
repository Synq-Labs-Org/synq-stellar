/**
 * Serves the private prover's files from the page's own origin, in development, preview and the built app, after checking
 * each against privacy/artifacts/manifest.json.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { ARTIFACTS, ARTIFACTS_PATH, PROVER_GLUE_SHA256 } from "./src/lib/private/pins.ts";

const DIR = fileURLToPath(new URL("../../privacy/artifacts/", import.meta.url));
const FILES = [ARTIFACTS.wasm, ARTIFACTS.provingKey, ARTIFACTS.verifyingKey];

function checked(name: string, sha256: string): Buffer {
  const bytes = readFileSync(`${DIR}${name}`);
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error(`privacy/artifacts/${name} is not the file this build pins`);
  return bytes;
}

export function privateArtifacts(headers: Readonly<Record<string, string>>): Plugin {
  return {
    name: "sync-private-artifacts",
    buildStart() { checked("private_prover.js", PROVER_GLUE_SHA256); },
    generateBundle() {
      for (const file of FILES) this.emitFile({ type: "asset", fileName: `${ARTIFACTS_PATH.slice(1)}/${file.name}`, source: checked(file.name, file.sha256) });
    },
    configureServer(server) {
      server.middlewares.use(ARTIFACTS_PATH, (request, response, next) => {
        const file = FILES.find((f) => request.url === `/${f.name}`);
        if (!file) return next();
        for (const [key, value] of Object.entries(headers)) response.setHeader(key, value);
        response.setHeader("content-type", file.name.endsWith(".wasm") ? "application/wasm" : "application/octet-stream");
        response.end(checked(file.name, file.sha256));
      });
    },
  };
}
