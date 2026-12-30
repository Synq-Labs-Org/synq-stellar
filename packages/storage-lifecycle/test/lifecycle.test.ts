/** FIXTURE tests: no network. */
import { Address, hash, Keypair, Networks, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { buildPlan, buildTransactions, code, instance, ledgersPerDay, rank, scanVault, addr, balance, bytes32, persistent, variant, type Limits } from "../src/index.ts";
import { contractId, ids, LATEST, map, seededVault } from "./fixture-ledger.ts";

const { vault, authority, asset, alice, bob } = ids;
const limits: Limits = { footprintEntries: 400, writeEntries: 200, writeBytes: 132_096, diskReadEntries: 200, diskReadBytes: 200_000, maxExtendTo: 3_110_399 };
const bobShares = persistent(vault, variant("Shares", addr(bob)), "x", "accounting");
const nonce = "ab".repeat(32);
const nonceEntry = persistent(authority, variant("Nonce", addr(alice), bytes32(nonce)), "x", "guard");

describe("code held by reference", () => {
  it("is followed to the tag entry and to the code it names, each with its own lifetime", async () => {
    const ledger = seededVault();
    const owner = contractId("release owner");
    const release = Buffer.from(hash(Buffer.from("released code")));
    const tag = persistent(owner, xdr.ScVal.scvExecutableTag("v1"), "x", "code");
    ledger.putContract(vault, null, {});
    ledger.put(instance(vault, "x"), xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableExternalRef(new xdr.ContractExecutableExternalRef({ executableOwner: Address.fromString(owner).toScAddress(), tag: "v1" })),
      storage: [new xdr.ScMapEntry({ key: variant("Config"), val: map({ mandate: addr(ids.mandate), authority: addr(authority), asset: addr(asset) }) })],
    })));
    ledger.put(tag, xdr.ScVal.scvBytes(release));
    ledger.entries.set(code(release, "x").id, { liveUntil: 0, val: xdr.LedgerEntryData.contractCode(
      new xdr.ContractCodeEntry({ ext: xdr.ContractCodeEntryExt.v0(), hash: release, code: Buffer.alloc(100) })) });
    const report = await scanVault(ledger.port, vault, { members: [bob] });
    expect(report.entries.find((e) => e.label === "vault code reference")?.state).toBe("live");
    expect(report.entries.find((e) => e.label === "vault code")?.state).toBe("archived");
  });
});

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

describe("a day of ledgers", () => {
  it.each([[2500, 34_560], [5000, 17_280], [6000, 17_280]])("at %i ms a ledger is %i ledgers, never fewer than at five seconds", (ms, ledgers) => {
    expect(ledgersPerDay(ms)).toBe(ledgers);
  });
});
