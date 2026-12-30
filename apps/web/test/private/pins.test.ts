import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TOKENS } from "../../src/lib/pins.ts";
import { exampleSnapshots, exampleWith, STEPS } from "../../src/lib/private/examples.ts";
import { ACCOUNT_WASM_SHA256, ARTIFACTS, ASSETS, POOL_WASM_SHA256, PROVER_GLUE_SHA256 } from "../../src/lib/private/pins.ts";
import { TESTNET_SMART_ACCOUNT } from "../../../../packages/identity/src/config.ts";

const root = new URL("../../../../privacy/artifacts/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("manifest.json", root), "utf8")) as { files: Record<string, { sha256: string; bytes: number }> };

describe("what the build pins", () => {
  it("is what the artifacts' manifest and the files say", () => {
    for (const file of Object.values(ARTIFACTS)) {
      expect({ sha256: file.sha256, bytes: file.bytes }).toEqual(manifest.files[file.name]);
      expect(createHash("sha256").update(readFileSync(new URL(file.name, root))).digest("hex")).toBe(file.sha256);
    }
    expect(PROVER_GLUE_SHA256).toBe(manifest.files["private_prover.js"]!.sha256);
    expect(POOL_WASM_SHA256).toBe(manifest.files["private_pool.wasm"]!.sha256);
  });

  it("names the same account code and test XLM as the rest of the app", () => {
    expect(ACCOUNT_WASM_SHA256).toBe(TESTNET_SMART_ACCOUNT.accountWasmHash);
    expect(ASSETS[0].contract).toBe(TOKENS.XLM);
  });

  it("has a made-up state for stories of every step", () => {
    for (const step of STEPS) expect(exampleWith("pay", step).actions.pay!.step).toBe(step);
    expect(Object.keys(exampleSnapshots).length).toBeGreaterThan(5);
  });
});
