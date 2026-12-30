/** Read-only TESTNET check against public contracts. Signs and submits nothing. */
import { TransactionBuilder } from "@stellar/stellar-sdk";
import { createChainClient } from "@sync-stellar/chain-stellar";
import { describe, expect, it } from "vitest";
import {
  addr, balance, buildPlan, buildTransactions, persistent, readEntries, readLimits, scanVault, sym, valueOf, variant,
} from "../src/index.ts";

/** A replaced deployment of these contracts that never held funds (evidence/P04/raw/superseded-deployment.json). */
const VAULT = "CA52YETKQIDPWTOFR7G3ALT6HJGNKWWYMTNUS3MYWTNBFPQG3SNBDMR7";
/** The pinned Blend testnet pool (config/testnet.manifest.json). */
const POOL = "CAPBMXIQTICKWFPWFDJWMAKBXBPJZUKLNONQH3MLPLLBKQ643CYN5PRW";
/** Any funded public account serves as the source of a simulation: the USDC testnet issuer. */
const SOURCE = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

describe("testnet, read only", () => {
  const client = createChainClient({ rpcUrl: process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org" });

  it("reads lifetimes, matches the key layouts and builds an unsigned extension", async () => {
    const server = await client.rpc();
    const limits = await readLimits(server);
    const report = await scanVault(server, VAULT);
    const rows = report.entries.filter((e) => e.state !== "absent").map((e) => [e.label, e.state, e.remaining, e.size]);

    const resList = persistent(POOL, sym("ResList"), "reserve list", "record");
    const list = await readEntries(server, [resList]);
    const reserve = (valueOf(list.entries[0]) as string[])[0]!;
    const keyed = await readEntries(server, [
      persistent(POOL, variant("ResData", addr(reserve)), "reserve data", "record"),
      balance(reserve, POOL, "pool token balance"),
    ]);

    // A wide threshold so that a batch exists whatever the current lifetimes are.
    const plan = buildPlan(report.entries, { limits, warnBelow: limits.maxExtendTo, extendTo: limits.maxExtendTo });
    const txs = await buildTransactions(server, plan, { source: SOURCE, networkPassphrase: client.network.passphrase });
    console.log(JSON.stringify({
      latestLedger: report.latestLedger, limits, problems: report.problems, rows,
      keyed: keyed.entries.map((e) => [e.label, e.state, e.remaining]),
      transactions: txs.map((t) => ({ kind: t.kind, entries: t.labels.length, feeStroops: String(t.feeStroops), error: t.error })),
    }));

    expect(report.problems).toEqual([]);
    expect(keyed.entries.map((e) => e.state)).toEqual(["live", "live"]);
    expect(txs.length).toBeGreaterThan(0);
    for (const t of txs) expect(TransactionBuilder.fromXdr(t.xdr!, client.network.passphrase).signatures).toHaveLength(0);
  }, 90_000);
});
