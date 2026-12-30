/** Loads the built prover from its artifacts folder in Node, after checking every file against the manifest. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Refusal } from "@sync-stellar/domain";
import type { PrivateProver } from "./prover.ts";
import { proverFromModule, type ProverModule } from "./wasm.ts";

export interface Artifacts {
  prover: PrivateProver;
  /** The bytes of transact.vk.json. */
  verifyingKey: Uint8Array;
}

export async function loadArtifacts(directory: string): Promise<Artifacts> {
  const dir = resolve(directory);
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { files: Record<string, { sha256: string }> };
  const checked = (name: string): Buffer => {
    const bytes = readFileSync(join(dir, name));
    if (createHash("sha256").update(bytes).digest("hex") !== manifest.files[name]?.sha256) throw new Refusal("ARTIFACT_CHANGED", { file: name });
    return bytes;
  };
  // The code is always the one kept in this repository; the folder must hold the same.
  if (!checked("private_prover.js").equals(readFileSync(new URL("../../../privacy/artifacts/private_prover.js", import.meta.url)))) {
    throw new Refusal("ARTIFACT_CHANGED", { file: "private_prover.js" });
  }
  const module = await import("../../../privacy/artifacts/private_prover.js") as unknown as ProverModule & { initSync(input: { module: Uint8Array }): unknown };
  module.initSync({ module: checked("private_prover_bg.wasm") });
  return { prover: proverFromModule(module, async () => checked("transact.pk")), verifyingKey: checked("transact.vk.json") };
}
