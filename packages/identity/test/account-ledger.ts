/** A fixture ledger holding one smart account in the layout of the pinned code. Unit-test data, not a network. */
import { nativeToScVal, Address, Contract, StrKey, xdr } from "@stellar/stellar-sdk";
import { createChainClient, type RpcPort } from "../../chain-stellar/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../domain/src/index.ts";
import { keyData, sym, TESTNET_SMART_ACCOUNT, u32, type Credential } from "../src/index.ts";

export const PINS = TESTNET_SMART_ACCOUNT;
export const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 9));
export const LEDGER = 1000;

export const passkey = (n: number, over: Partial<Credential> = {}): Credential => ({
  credentialId: Buffer.alloc(16, n).toString("base64url"), userId: "u", publicKey: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, n)]),
  kind: "EMULATOR", role: n === 1 ? "OWNER" : "RECOVERY", active: true, approvedBy: n === 1 ? null : Buffer.alloc(16, 1).toString("base64url"), removed: false, ...over,
});

export type Signer = { key: Buffer; verifier?: string } | { delegated: string };
export interface Rule { id: number; signers?: Signer[]; policies?: number[]; validUntil?: number; type?: xdr.ScVal; ttl?: number; missing?: boolean }
export interface Spec {
  rules: Rule[];
  wasmHash?: string;
  verifierWasmHash?: string;
  count?: number;
  nextId?: number;
  extraKey?: string;
  instanceTtl?: number;
  signerTtl?: number;
}

export const ruleFor = (id: number, c: Credential, over: Omit<Rule, "id" | "signers"> = {}): Rule => ({ id, signers: [{ key: keyData(c) }], ...over });

const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k]! })));
const vec = (items: xdr.ScVal[]) => xdr.ScVal.scvVec(items);
const address = (a: string) => nativeToScVal(Address.fromString(a));
const contractData = (val: unknown) => ({ type: "contractData", contractData: { val } });
const instance = (wasmHash: string, storage: xdr.ScMapEntry[]) => contractData({
  type: "scvContractInstance",
  instance: { executable: { type: "contractExecutableWasm", wasmHash: { toXdr: () => Buffer.from(wasmHash, "hex") } }, storage },
});

const persistent = (contract: string, name: string, id: number) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: new Address(contract).toScAddress(), key: vec([sym(name), u32(id)]), durability: xdr.ContractDataDurability.persistent,
}));

function entries(spec: Spec) {
  const out = new Map<string, { key: xdr.LedgerKey; val: unknown; liveUntilLedgerSeq: number }>();
  const put = (key: xdr.LedgerKey, val: unknown, ttl = LEDGER + 100) => out.set(key.toXdr("base64"), { key, val, liveUntilLedgerSeq: ttl });
  const live = spec.rules.filter((r) => !r.missing);
  const nextId = spec.nextId ?? Math.max(...spec.rules.map((r) => r.id)) + 1;
  const counters: [string, number][] = [["Count", spec.count ?? spec.rules.length], ["NextId", nextId], ["NextSignerId", 9]];
  const storage = counters.map(([k, v]) => new xdr.ScMapEntry({ key: vec([sym(k)]), val: u32(v) }));
  if (spec.extraKey) storage.push(new xdr.ScMapEntry({ key: vec([sym(spec.extraKey)]), val: u32(1) }));
  put(new Contract(ACCOUNT).getFootprint(), instance(spec.wasmHash ?? PINS.accountWasmHash, storage), spec.instanceTtl);
  put(new Contract(PINS.webauthnVerifier).getFootprint(), instance(spec.verifierWasmHash ?? PINS.verifierWasmHash, []));
  for (const hash of [PINS.accountWasmHash, PINS.verifierWasmHash]) put(xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hash, "hex") })), {});
  let signerId = 0;
  for (const rule of live) {
    const ids = (rule.signers ?? []).map((s) => {
      const id = signerId++;
      const signer = "delegated" in s ? vec([sym("Delegated"), address(s.delegated)])
        : vec([sym("External"), address(s.verifier ?? PINS.webauthnVerifier), xdr.ScVal.scvBytes(s.key)]);
      put(persistent(ACCOUNT, "SignerData", id), contractData(struct({ count: u32(1), signer })), spec.signerTtl);
      return u32(id);
    });
    put(persistent(ACCOUNT, "ContextRuleData", rule.id), contractData(struct({
      context_type: rule.type ?? vec([sym("Default")]), name: xdr.ScVal.scvString("owner"), policy_ids: vec((rule.policies ?? []).map(u32)),
      signer_ids: vec(ids), valid_until: rule.validUntil === undefined ? xdr.ScVal.scvVoid() : u32(rule.validUntil),
    })), rule.ttl);
  }
  return out;
}

/** `ledger.spec` may be changed between reads. `ledger.sequence` is what the node says it is at. */
export function accountLedger(spec: Spec) {
  const state = { spec, sequence: LEDGER, reads: 0, down: false, onRead: (() => {}) as (read: number) => void };
  const server = {
    getNetwork: async () => ({ passphrase: TESTNET_PASSPHRASE }),
    async getLedgerEntries(...keys: xdr.LedgerKey[]) {
      if (state.down) throw new Error("connection refused");
      state.onRead(++state.reads);
      const all = entries(state.spec);
      return { entries: keys.flatMap((k) => all.get(k.toXdr("base64")) ?? []), latestLedger: state.sequence };
    },
  } as unknown as RpcPort;
  return { state, client: createChainClient({ rpcUrl: "https://rpc.invalid", server }) };
}
