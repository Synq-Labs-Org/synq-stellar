/** FIXTURE tests: no network. */
import { Keypair, Networks, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { buildPlan, buildTransactions, rank, scanVault, addr, balance, bytes32, persistent, variant, type Limits } from "../src/index.ts";
import { ids, LATEST, seededVault } from "./fixture-ledger.ts";

const { vault, authority, asset, alice, bob } = ids;
const limits: Limits = { footprintEntries: 400, writeEntries: 200, writeBytes: 132_096, diskReadEntries: 200, diskReadBytes: 200_000, maxExtendTo: 3_110_399 };
const bobShares = persistent(vault, variant("Shares", addr(bob)), "x", "accounting");
const nonce = "ab".repeat(32);
const nonceEntry = persistent(authority, variant("Nonce", addr(alice), bytes32(nonce)), "x", "guard");

describe("scanVault", () => {
  it("accounts for every share when all holders are named", async () => {
    const report = await scanVault(seededVault().port, vault, { members: [bob] });
    expect(report.problems).toEqual([]);
    const labels = report.entries.filter((e) => e.state === "live").map((e) => e.label);
    expect(labels).toEqual(expect.arrayContaining([`shares of ${bob}`, "redemption request 2", "lease 1", "vault base balance", `member wallet ${bob} code`]));
  });

  it("reports shares it cannot see instead of treating them as zero", async () => {
    const report = await scanVault(seededVault().port, vault);
    expect(report.problems).toEqual([{ code: "UNACCOUNTED", detail: "shares: entries sum to 700, vault total is 1000" }]);
  });

  it("still reads and counts an archived entry", async () => {
    const ledger = seededVault();
    ledger.setLifetime(bobShares, 0);
    const report = await scanVault(ledger.port, vault, { members: [bob] });
    expect(report.problems).toEqual([]);
    expect(report.entries.find((e) => e.id === bobShares.id)).toMatchObject({ state: "archived", remaining: null });
  });

  it("does not read an unused-looking nonce as safe once it is archived", async () => {
    const ledger = seededVault();
    ledger.put(nonceEntry, xdr.ScVal.scvBool(true), LATEST - 1);
    const report = await scanVault(ledger.port, vault, { members: [bob], nonces: [{ agent: alice, nonce }] });
    expect(report.entries.find((e) => e.id === nonceEntry.id)).toMatchObject({ state: "archived", remaining: -1 });
  });

  it("flags a missing lifetime, a short token balance and an unknown vault", async () => {
    const ledger = seededVault();
    ledger.setLifetime(bobShares, undefined);
    ledger.entries.delete(balance(asset, vault, "x").id);
    const report = await scanVault(ledger.port, vault, { members: [bob] });
    expect(report.problems.map((p) => p.code).sort()).toEqual(["SHORT_BALANCE", "UNKNOWN_LIFETIME"]);
    expect((await scanVault(ledger.port, ids.pool)).problems[0]?.code).toBe("MISSING");
  });
});

describe("plan", () => {
  const scan = async () => {
    const ledger = seededVault();
    ledger.setLifetime(bobShares, 0);
    ledger.setLifetime(balance(asset, vault, "x"), LATEST + 100);
    return { ledger, report: await scanVault(ledger.port, vault, { members: [bob] }) };
  };

  it("ranks archived first, then the soonest to lapse", async () => {
    const { report } = await scan();
    expect(rank(report.entries, 1000).slice(0, 2).map((e) => e.risk)).toEqual(["archived", "expiring"]);
  });

  it("restores before extending, within the per-transaction limits", async () => {
    const { report } = await scan();
    const plan = buildPlan(report.entries, { limits });
    expect(plan.batches.map((b) => [b.kind, b.entries.length, b.extendTo])).toEqual([["restore", 1, null], ["extend", 1, 2_073_600]]);
    const small = buildPlan(report.entries, { limits: { ...limits, diskReadEntries: 3 }, warnBelow: 2_050_000, extendShared: true });
    expect(small.batches.filter((b) => b.kind === "extend").length).toBeGreaterThan(1);
    expect(small.batches.every((b) => b.entries.length <= 3)).toBe(true);
    expect(buildPlan(report.entries, { limits: { ...limits, writeBytes: 10 } }).oversize).toHaveLength(1);
  });

  it("returns unsigned envelopes with consecutive sequence numbers", async () => {
    const { ledger, report } = await scan();
    const source = Keypair.random().publicKey();
    const txs = await buildTransactions(ledger.port, buildPlan(report.entries, { limits }), { source, networkPassphrase: Networks.TESTNET });
    const parsed = txs.map((t) => TransactionBuilder.fromXdr(t.xdr!, Networks.TESTNET));
    expect(parsed.map((t) => t.signatures.length)).toEqual([0, 0]);
    expect(parsed.map((t) => ("sequence" in t ? t.sequence : ""))).toEqual(["42", "43"]);
  });

  it("gives nothing to sign when simulation fails", async () => {
    const { ledger, report } = await scan();
    ledger.simulationError = "fixture failure";
    const txs = await buildTransactions(ledger.port, buildPlan(report.entries, { limits }), { source: alice, networkPassphrase: Networks.TESTNET });
    expect(txs.map((t) => [t.xdr, t.error])).toEqual([[null, "fixture failure"], [null, "fixture failure"]]);
  });
});
