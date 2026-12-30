import { Account, Asset, Keypair, Operation, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { describe, expect, it } from "vitest";
import { accountOperations, buildAccountTransaction, cosignAccountTransaction, readAccount, TEST_DOLLAR, type AccountPlan } from "../src/index.ts";
import { contract, me, PASSPHRASE, relayer } from "./fixtures.ts";

const PLAN: AccountPlan = { account: me.publicKey(), trustlines: [TEST_DOLLAR], vault: contract(4) };
const SOURCE = { address: relayer.publicKey(), sequence: "41" };
const NOW = 1_800_000_000;
const SEEN = { now: NOW, passphrase: PASSPHRASE, relayer: relayer.publicKey() };
const open = () => buildAccountTransaction("open", PLAN, SOURCE, NOW, PASSPHRASE);
const custom = (operations: xdr.Operation[], maxTime = NOW + 60): Transaction => {
  const b = new TransactionBuilder(new Account(SOURCE.address, SOURCE.sequence), { fee: "100", networkPassphrase: PASSPHRASE, timebounds: { minTime: 0, maxTime } });
  for (const op of operations) b.addOperation(op);
  return b.build();
};

describe("the account of a one-time address", () => {
  it("opens with no XLM of its own, its reserves carried by the relayer", () => {
    const tx = open();
    expect(tx.operations.map((o) => o.type)).toEqual(["beginSponsoringFutureReserves", "createAccount", "changeTrust", "manageData", "endSponsoringFutureReserves"]);
    expect(tx.operations[1]).toMatchObject({ destination: me.publicKey(), startingBalance: "0.0000000" });
    cosignAccountTransaction(tx, "open", PLAN, me, SEEN);
    expect(tx.signatures).toHaveLength(1);
  });

  it("closes by removing what it added and merging into the relayer", () => {
    const tx = buildAccountTransaction("close", PLAN, SOURCE, NOW, PASSPHRASE);
    expect(tx.operations.map((o) => o.type)).toEqual(["changeTrust", "manageData", "accountMerge"]);
    expect(() => cosignAccountTransaction(tx, "close", PLAN, me, SEEN)).toThrow("REQUEST_INVALID");
    cosignAccountTransaction(tx, "close", PLAN, me, { ...SEEN, holdsNothing: true });
    expect(tx.signatures).toHaveLength(1);
  });

  it("signs nothing but exactly that", () => {
    const ops = accountOperations("open", PLAN, relayer.publicKey());
    const drain = Operation.payment({ source: me.publicKey(), destination: relayer.publicKey(), asset: Asset.native(), amount: "1" });
    const signer = Operation.setOptions({ source: me.publicKey(), signer: { ed25519PublicKey: Keypair.random().publicKey(), weight: 255 } });
    for (const tx of [custom([...ops, drain]), custom([...ops.slice(0, -1), signer, ops.at(-1)!]), custom(ops.slice(1)), custom(ops, NOW + 3600), custom(ops, NOW)]) {
      expect(() => cosignAccountTransaction(tx, "open", PLAN, me, SEEN)).toThrow("REQUEST_INVALID");
      expect(tx.signatures).toHaveLength(0);
    }
    const elsewhere = custom([Operation.accountMerge({ source: me.publicKey(), destination: Keypair.random().publicKey() })]);
    expect(() => cosignAccountTransaction(elsewhere, "close", { account: me.publicKey(), trustlines: [] }, me, { ...SEEN, holdsNothing: true })).toThrow("REQUEST_INVALID");
    expect(() => cosignAccountTransaction(open(), "open", PLAN, me, { ...SEEN, relayer: Keypair.random().publicKey() })).toThrow("REQUEST_INVALID");
  });

  it("counts a sponsored account's XLM as free, and keeps back the reserve of one that carries its own", async () => {
    const entry = (sponsored: number) => ({ val: xdr.LedgerEntryData.account(new xdr.AccountEntry({
      accountId: me.xdrAccountId(), balance: 50_000_000n, seqNum: 1n, numSubEntries: 1, inflationDest: null, flags: 0, homeDomain: "",
      thresholds: Buffer.from([1, 0, 0, 0]), signers: [],
      ext: xdr.AccountEntryExt.v1(new xdr.AccountEntryExtensionV1({
        liabilities: new xdr.Liabilities({ buying: 0n, selling: 0n }),
        ext: xdr.AccountEntryExtensionV1Ext.v2(new xdr.AccountEntryExtensionV2({ numSponsored: sponsored, numSponsoring: 0, signerSponsoringIDs: [], ext: xdr.AccountEntryExtensionV2Ext.v0() })),
      })),
    })) });
    const read = (sponsored: number) => readAccount({ rpc: async () => ({ getLedgerEntries: async () => ({ latestLedger: 5, entries: [entry(sponsored)] }) }) } as unknown as ChainClient, me.publicKey());
    expect(await read(3)).toMatchObject({ exists: true, xlm: 50_000_000n, reserve: 0n, ledger: 5 });
    expect((await read(0)).reserve).toBe(15_000_000n);
  });
});
