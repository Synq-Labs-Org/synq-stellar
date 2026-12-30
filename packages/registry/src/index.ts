import { readFileSync } from "node:fs";
import { parseManifest, type Manifest } from "./manifest.ts";

export * from "./health.ts";
export * from "./manifest.ts";

export function loadManifest(path: string | URL): Manifest {
  return parseManifest(JSON.parse(readFileSync(path, "utf8")));
}
export * from "./assets.ts";
export * from "./known-coins.ts";
