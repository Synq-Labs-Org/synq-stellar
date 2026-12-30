// Writes artifacts/manifest.json: the SHA-256 and size of every built file.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../artifacts/", import.meta.url));
const files = {};
for (const name of readdirSync(dir).sort()) {
  if (name === "manifest.json" || name.startsWith(".")) continue;
  const bytes = readFileSync(dir + name);
  files[name] = { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
}
writeFileSync(dir + "manifest.json", JSON.stringify({ files }, null, 2) + "\n");
