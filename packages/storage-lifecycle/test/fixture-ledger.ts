/** FIXTURE: an in-memory stand-in for RPC. Every address, value and lifetime here is invented. */
import { Account, hash, Keypair, nativeToScVal, rpc, SorobanDataBuilder, StrKey, xdr } from "@stellar/stellar-sdk";
import type { ReadPort } from "../src/entries.ts";
import { addr, balance, code, instance, persistent, sym, u32, u64, variant, type Target } from "../src/keys.ts";

export const LATEST = 1_000_000;
export const contractId = (name: string) => StrKey.encodeContract(hash(Buffer.from(name)));
export const account = (name: string) => Keypair.fromRawEd25519Seed(hash(Buffer.from(name))).publicKey();

export const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
export const vec = (...items: xdr.ScVal[]) => xdr.ScVal.scvVec(items);
export const map = (o: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.keys(o).sort().map((k) => new xdr.ScMapEntry({ key: sym(k), val: o[k]! })));

export interface Stored { val: xdr.LedgerEntryData; liveUntil: number | undefined }

export class FixtureLedger {
  readonly entries = new Map<string, Stored>();
  simulationError: string | null = null;
  /** The ledger the node is at; a test that lets time pass moves it. */
  latest = LATEST;
  calls = 0;

  put(t: Target, value: xdr.ScVal, liveUntil: number | undefined = LATEST + 2_000_000): void {
    const k = t.key.type === "contractData" ? t.key.contractData : null;
    this.entries.set(t.id, { liveUntil, val: xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(), contract: k!.contract, key: k!.key, durability: k!.durability, val: value,
    })) });
  }

  putContract(id: string, wasm: string | null, storage: Record<string, xdr.ScVal> = {}, liveUntil?: number): void {
    const wasmHash = wasm === null ? null : Buffer.from(hash(Buffer.from(wasm)));
    const executable = wasmHash ? xdr.ContractExecutable.contractExecutableWasm(wasmHash)
      : xdr.ContractExecutable.contractExecutableStellarAsset();
    this.put(instance(id, "x"), xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
      executable,
      storage: Object.entries(storage).map(([name, val]) => new xdr.ScMapEntry({ key: variant(name), val })),
    })), liveUntil);
    if (wasmHash) {
      this.entries.set(code(wasmHash, "x").id, { liveUntil: liveUntil ?? LATEST + 2_000_000, val: xdr.LedgerEntryData.contractCode(
        new xdr.ContractCodeEntry({ ext: xdr.ContractCodeEntryExt.v0(), hash: wasmHash, code: Buffer.alloc(100) })) });
    }
  }

  setLifetime(t: Target, liveUntil: number | undefined): void {
    this.entries.get(t.id)!.liveUntil = liveUntil;
  }

  readonly port: ReadPort = {
    getLedgerEntries: async (...keys) => {
      this.calls += 1;
      return { latestLedger: this.latest, entries: keys.flatMap((key) => {
        const s = this.entries.get(key.toXdr("base64"));
        return s ? [{ key, val: s.val, ...(s.liveUntil === undefined ? {} : { liveUntilLedgerSeq: s.liveUntil }) }] : [];
      }) };
    },
    getAccount: async (id) => new Account(id, "41"),
    simulateTransaction: async () => (this.simulationError !== null
      ? { _parsed: true, id: "fixture", latestLedger: LATEST, events: [], error: this.simulationError }
      : { _parsed: true, id: "fixture", latestLedger: LATEST, events: [], minResourceFee: "5000", transactionData: new SorobanDataBuilder() }
    ) as unknown as rpc.Api.SimulateTransactionResponse,
  };
}

export const ids = {
  vault: contractId("vault"), mandate: contractId("mandate"), authority: contractId("authority"), asset: contractId("asset"),
  pool: contractId("pool"), alice: account("alice"), bob: contractId("bob-passkey"),
};

/** A vault where alice and the removed member bob hold shares, and alice has one open redemption. */
export function seededVault(): FixtureLedger {
  const l = new FixtureLedger();
  const { vault, mandate, authority, asset, pool, alice, bob } = ids;
  l.putContract(vault, "vault-wasm", { Config: map({ mandate: addr(mandate), authority: addr(authority), asset: addr(asset) }) });
  l.putContract(mandate, "mandate-wasm", { Config: map({ founders: vec(addr(alice)) }) });
  l.putContract(authority, "authority-wasm", { NextId: u64(2n) });
  l.putContract(asset, null);
  l.putContract(pool, "pool-wasm");
  l.putContract(bob, "account-wasm");
  const put = (contract: string, key: xdr.ScVal, value: xdr.ScVal) => l.put(persistent(contract, key, "x", "record"), value);
  put(mandate, variant("Active"), map({ epoch: u32(1), hash: xdr.ScVal.scvBytes(hash(Buffer.from("m"))),
    params: map({ members: vec(addr(alice)), pools: vec(map({ pool: addr(pool) })), debt: xdr.ScVal.scvVoid() }) }));
  put(vault, variant("Idle"), i128(400n));
  put(vault, variant("TotalShares"), i128(1000n));
  put(vault, variant("TotalLocked"), i128(100n));
  put(vault, variant("Earmarked"), i128(0n));
  put(vault, variant("NextRequest"), u64(3n));
  put(vault, variant("Pools"), vec(addr(pool)));
  put(vault, variant("Shares", addr(alice)), i128(700n));
  put(vault, variant("Shares", addr(bob)), i128(300n));
  put(vault, variant("Locked", addr(alice)), i128(100n));
  put(vault, variant("Request", u64(2n)), map({ shares: i128(100n), earmarked: i128(0n) }));
  put(authority, variant("Lease", u64(1n)), map({ spent: i128(5n) }));
  l.put(balance(asset, vault, "x"), map({ amount: i128(400n) }));
  return l;
}
