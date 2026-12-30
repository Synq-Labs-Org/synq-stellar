/** TESTNET_READ: real reads against the public testnet RPC. No signing, no submission. Run with `pnpm test:live`. */
import { Asset } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { loadManifest, probeRegistry } from "../../registry/src/index.ts";
import { createChainClient, pollEvents, readBalances, readContract, readContractIdentity } from "../src/index.ts";

const client = createChainClient({ rpcUrl: process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org" });
const example = loadManifest(new URL("../../registry/testnet.manifest.example.json", import.meta.url));
const xlm = Asset.native().contractId(client.network.passphrase);

describe("live testnet reads", { timeout: 60_000 }, () => {
  it("P01-T01 observes the testnet passphrase before use", async () => {
    await expect(client.rpc()).resolves.toBeDefined();
  });

  it("P01-T02 finds every pinned example identity unchanged on chain", async () => {
    const health = await probeRegistry(client, example);
    expect(health.map((h) => [h.pluginId, h.status, h.reasons])).toEqual([["stellar-assets", "ENABLED", []], ["cctp", "ENABLED", []]]);
    expect(health.every((h) => (h.ledger ?? 0) > 0)).toBe(true);
  });

  it("reads contracts by simulation with the ledger number", async () => {
    const read = await readContract(client, xlm, "decimals");
    expect(read.value).toBe(7);
    expect(read.ledger).toBeGreaterThan(0);
    expect(await readContractIdentity(client, xlm)).toMatchObject({ kind: "SAC", asset: "native", wasmHash: null });
    const [balance] = await readBalances(client, [{ token: xlm, holder: xlm }]);
    expect(typeof balance!.atoms).toBe("bigint");
  });

  it("polls events with a cursor and reports a retention gap", async () => {
    const server = await client.rpc();
    const latest = await server.getLatestLedger();
    const first = await pollEvents(client, { contracts: [xlm], startLedger: latest.sequence - 50, limit: 2 });
    expect(first.gap).toBeNull();
    const second = await pollEvents(client, { contracts: [xlm], cursor: first.next!, limit: 2 });
    expect(second.next!.ledger).toBeGreaterThanOrEqual(first.next!.ledger);
    const stale = await pollEvents(client, { contracts: [xlm], startLedger: 2 });
    expect(stale.gap).not.toBeNull();
    expect(stale.next).toBeNull();
  });
});
