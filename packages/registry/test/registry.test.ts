/** LOCAL_UNIT: the contract instances below are fixtures, not chain reads. */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createChainClient, type RpcPort } from "../../chain-stellar/src/index.ts";
import { FixtureRpc, xdr } from "../../chain-stellar/test/fixtures.ts";
import { assertEnabled, loadManifest, manifestSchema, networkWasReset, parseManifest, probeRegistry, type Manifest } from "../src/index.ts";

const example = loadManifest(new URL("../testnet.manifest.example.json", import.meta.url));
const forwarder = example.plugins[1]!.contracts[0]!;

/** Serves a wasm instance for the forwarder and no entry for anything else. */
function clientServing(wasmHash: string | null, latest?: number) {
  const port = {
    ...new FixtureRpc().asPort(),
    getLatestLedger: async () => ({ id: "FIXTURE", sequence: latest, closeTime: "0" }),
    getLedgerEntries: async () => ({
      latestLedger: 1000,
      entries: wasmHash === null ? [] : [{ val: { type: "contractData", contractData: { val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(wasmHash), storage: null })) } } }],
    }),
  } as unknown as RpcPort;
  return createChainClient({ rpcUrl: "https://fixture.invalid", server: port });
}

const only = (manifest: Manifest): Manifest => ({ ...manifest, plugins: [manifest.plugins[1]!] });

describe("P01-T02 registry integrity", () => {
  it("enables a capability only when the wasm hash matches", async () => {
    const [health] = await probeRegistry(clientServing(forwarder.wasmHash), only(example));
    expect(health).toEqual({ pluginId: "cctp", status: "ENABLED", reasons: [], ledger: 1000 });
  });

  it("disables the capability with a reason on a substituted hash, asset kind or missing contract", async () => {
    for (const [served, reason] of [["ab".repeat(32), "WASM_HASH_MISMATCH"], [null, "CONTRACT_NOT_FOUND"]] as const) {
      const health = await probeRegistry(clientServing(served), only(example));
      expect(health[0]).toMatchObject({ status: "DISABLED", reasons: [`forwarder: ${reason}`] });
      expect(() => assertEnabled(health, "cctp")).toThrow("CAPABILITY_DISABLED");
    }
    const asToken = { ...example, plugins: [example.plugins[0]!] };
    const health = await probeRegistry(clientServing("ab".repeat(32)), asToken);
    expect(health[0]!.reasons).toContain("usdc: WASM_HASH_MISMATCH");
  });

  it("never enables an unpinned or unknown capability", async () => {
    const blocked = structuredClone(only(example));
    blocked.plugins[0]!.contracts[0]!.status = "BLOCKED_PROVIDER";
    const health = await probeRegistry(clientServing(forwarder.wasmHash), blocked);
    expect(health[0]!.status).toBe("BLOCKED_PROVIDER");
    expect(() => assertEnabled(health, "cctp")).toThrow("CAPABILITY_DISABLED");
    expect(() => assertEnabled(health, "blend")).toThrow("CAPABILITY_DISABLED");
  });

  it("refuses malformed manifests", () => {
    const edit = (f: (m: Manifest) => void) => { const m = structuredClone(example); f(m); return () => parseManifest(m); };
    expect(edit((m) => { m.network.networkId = "00".repeat(32); })).toThrow("NETWORK_MISMATCH");
    expect(edit((m) => { (m.network as { passphrase: string }).passphrase = "Public Global Stellar Network ; September 2015"; })).toThrow("MANIFEST_INVALID");
    expect(edit((m) => { m.plugins[1]!.contracts[0]!.wasmHash = null; })).toThrow("MANIFEST_INVALID");
    expect(edit((m) => { m.plugins[1]!.contracts[0]!.address = `C${"A".repeat(55)}`; })).toThrow("MANIFEST_INVALID");
    expect(edit((m) => { m.plugins.push(m.plugins[0]!); })).toThrow("MANIFEST_INVALID");
  });

  it("ships a JSON schema that matches the runtime schema", () => {
    const shipped = JSON.parse(readFileSync(new URL("../manifest.schema.json", import.meta.url), "utf8"));
    expect(shipped).toEqual(z.toJSONSchema(manifestSchema));
  });
});

describe("a testnet reset", () => {
  const deployedAt = (ledger: number) => {
    const manifest = structuredClone(only(example));
    manifest.plugins[0]!.contracts[0]!.deployedLedger = ledger;
    return parseManifest(manifest);
  };

  it("is a latest ledger below the one the contract was deployed at, and nothing else", () => {
    expect([999, 1000, 1001].map((latest) => networkWasReset(latest, 1000))).toEqual([true, false, false]);
  });

  // The fixture node's latest ledger is 1000.
  it("disables the capability and says the network was reset", async () => {
    for (const served of [null, forwarder.wasmHash]) {
      const health = await probeRegistry(clientServing(served, 1000), deployedAt(1001));
      // Not "contract not found", and not enabled by a copy put at the same address on the new network.
      expect(health).toEqual([{ pluginId: "cctp", status: "DISABLED", reasons: ["forwarder: NETWORK_RESET"], ledger: 1000 }]);
      expect(() => assertEnabled(health, "cctp")).toThrow("CAPABILITY_DISABLED");
    }
  });

  it("changes nothing on the network the contract was deployed to", async () => {
    for (const ledger of [1, 1000]) {
      const [health] = await probeRegistry(clientServing(forwarder.wasmHash, 1000), deployedAt(ledger));
      expect(health).toMatchObject({ status: "ENABLED", reasons: [] });
    }
    const [gone] = await probeRegistry(clientServing(null, 1000), deployedAt(1000));
    expect(gone!.reasons).toEqual(["forwarder: CONTRACT_NOT_FOUND"]);
  });

  it("is not claimed when the latest ledger cannot be read", async () => {
    for (const latest of [0, Number.NaN, undefined]) {
      const [health] = await probeRegistry(clientServing(forwarder.wasmHash, latest), deployedAt(1000));
      expect(health).toMatchObject({ status: "DISABLED", reasons: ["forwarder: LEDGER_UNREADABLE"] });
    }
  });

  it("is refused as a deployment ledger unless it is a whole number above zero", () => {
    for (const ledger of [0, -1, 1.5]) expect(() => deployedAt(ledger)).toThrow("MANIFEST_INVALID");
  });

  /** Leaving must not depend on this health: a reset is reported, never used to hold anybody's exit. */
  it("is asked about by no server or worker path that runs", () => {
    const root = new URL("../../../", import.meta.url);
    const sources = ["apps/api/src", ...readdirSync(new URL("workers/", root)).map((w) => `workers/${w}/src`)].flatMap((folder) => {
      try {
        return readdirSync(new URL(`${folder}/`, root), { recursive: true, encoding: "utf8" })
          .filter((file) => file.endsWith(".ts")).map((file) => `${folder}/${file}`);
      } catch {
        return [];
      }
    });
    expect(sources.length).toBeGreaterThan(10);
    const read = (file: string) => readFileSync(new URL(file, root), "utf8");
    // The one gate on health is a check that nothing calls.
    expect(sources.filter((f) => /\b(assertEnabled|probePlugin|probeRegistry)\b/.test(read(f)))).toEqual(["workers/execution/src/deployment.ts"]);
    expect(sources.filter((f) => /\bassertDeployed\b/.test(read(f)))).toEqual(["workers/execution/src/deployment.ts"]);
  });
});
