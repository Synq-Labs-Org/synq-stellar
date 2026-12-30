/**
 * LOCAL_UNIT fixtures for the two-coin group screens. Arguments are written out by hand in the order of the
 * asset-vault and asset-mandate contract functions, encoded by the Stellar SDK and digested by the server's own digest,
 * so the browser's decoder and its expectations are checked against an independent encoder. Nothing here is deployed.
 */
import { Address, nativeToScVal, xdr } from "../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js";
import { authDigest } from "../../../packages/identity/src/approval.ts";
import type { Action, GroupContracts, Payload } from "../src/lib/asset-groups-check.ts";
import { TESTNET_PASSPHRASE } from "../src/lib/network.ts";
import { TOKENS } from "../src/lib/pins.ts";

export const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
export const SECONDS = NOW / 1000;
const at = (n: number): string => Address.contract(Buffer.alloc(32, n)).toString();
export const MEMBER = at(1);
export const HOLDER = at(2);
export const VAULT = at(3);
export const MANDATE = at(4);
export const POOL = at(5);
export const OTHER_CONTRACT = at(6);
export const PINS = { vaultCode: "11".repeat(32), mandateCode: "22".repeat(32), authorityCode: "aa".repeat(32) };
export const GROUP: GroupContracts = { vault: VAULT, mandate: MANDATE, authority: OTHER_CONTRACT, ...PINS };
const RULES = "33".repeat(32);
const OP = "44".repeat(32);

export function instanceEntryXdr(contract: string, wasmHash: string, storage: [string, xdr.ScVal][]): string {
  return xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
    ext: xdr.ExtensionPoint.v0(),
    contract: Address.fromString(contract).toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent,
    val: xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(wasmHash, "hex")),
      storage: storage.map(([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(k)]), val })),
    })),
  })).toXdr("base64");
}

const configMap = (fields: Record<string, string>) => xdr.ScVal.scvMap(
  Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: Address.fromString(fields[k]!).toScVal() })),
);

/** Valid JSON-RPC getLedgerEntries response for an asset group's vault, mandate and authority. */
export function assetNodeEntries(group: GroupContracts = GROUP, over: {
  vaultCode?: string; mandateCode?: string; authorityCode?: string;
  vaultLinks?: Record<string, string>; mandateLinks?: Record<string, string>; authorityPair?: [string, string];
} = {}) {
  return {
    jsonrpc: "2.0",
    id: 1,
    result: {
      entries: [
        { xdr: instanceEntryXdr(group.vault, over.vaultCode ?? group.vaultCode, [["Config", configMap(over.vaultLinks ?? { mandate: group.mandate, authority: group.authority, usdc: TOKENS.USDC, xlm: TOKENS.XLM })]]) },
        { xdr: instanceEntryXdr(group.mandate, over.mandateCode ?? group.mandateCode, [["Config", configMap(over.mandateLinks ?? { vault: group.vault, authority: group.authority, usdc: TOKENS.USDC, xlm: TOKENS.XLM })]]) },
        { xdr: instanceEntryXdr(group.authority, over.authorityCode ?? group.authorityCode ?? PINS.authorityCode, [["Config", xdr.ScVal.scvVec((over.authorityPair ?? [group.mandate, group.vault]).map(address))]]) },
      ],
    },
  };
}

export const ACTIONS = {
  deposit: { fn: "deposit", coin: "USDC", amount: 500_000_000n, minShares: 490_000_000n, mandateHash: RULES, deadline: SECONDS + 600, opId: OP, allowPriced: false },
  deposit_ratio: { fn: "deposit_ratio", most: [500_000_000n, 2_000_000_000n], take: [500_000_000n, 1_900_000_000n], minShares: 490_000_000n, mandateHash: RULES, deadline: SECONDS + 600, opId: OP },
  redeem_in_kind: { fn: "redeem_in_kind", shares: 100_000_000n, min: [1n, 2n], forfeit: [{ kind: "Free", coin: "XLM" }, { kind: "Pool", pool: POOL, coin: "USDC" }], opId: OP },
  request_redeem: { fn: "request_redeem", shares: 100_000_000n, min: [1n, 2n], deadline: SECONDS + 7 * 86_400, opId: OP },
  cancel_redeem: { fn: "cancel_redeem", requestId: OP },
  unwind_for_exit: { fn: "unwind_for_exit", requestId: OP, pool: POOL, coin: "XLM" },
  approve: { fn: "approve", hash: RULES },
  pause: { fn: "pause" },
  revoke_agent: { fn: "revoke_agent" },
  pay_out_former: { fn: "pay_out_former", holder: HOLDER },
} satisfies Record<Action["fn"], Action>;

export interface Tree { contract: string; fn: string; args: xdr.ScVal[]; sub: Tree[] }
export const address = (v: string): xdr.ScVal => Address.fromString(v).toScVal();
export const i128 = (v: bigint): xdr.ScVal => nativeToScVal(v, { type: "i128" });
export const u32 = (v: number): xdr.ScVal => xdr.ScVal.scvU32(v);
export const u64 = (v: number): xdr.ScVal => nativeToScVal(BigInt(v), { type: "u64" });
export const bytes = (v: string): xdr.ScVal => xdr.ScVal.scvBytes(Buffer.from(v, "hex"));
const tagged = (name: string, ...rest: xdr.ScVal[]): xdr.ScVal => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), ...rest]);
export const transfer = (token: string, amount: bigint, from = MEMBER, to = VAULT): Tree => ({ contract: token, fn: "transfer", args: [address(from), address(to), i128(amount)], sub: [] });

export function treeOf(name: Action["fn"]): Tree {
  const me = address(MEMBER);
  const vault = (args: xdr.ScVal[], sub: Tree[] = []): Tree => ({ contract: VAULT, fn: name, args, sub });
  const mandate = (args: xdr.ScVal[]): Tree => ({ contract: MANDATE, fn: name, args, sub: [] });
  switch (name) {
    case "deposit": return vault([me, me, u32(0), i128(500_000_000n), i128(490_000_000n), bytes(RULES), u64(SECONDS + 600), bytes(OP), xdr.ScVal.scvBool(false)], [transfer(TOKENS.USDC, 500_000_000n)]);
    case "deposit_ratio": return vault([me, me, i128(500_000_000n), i128(2_000_000_000n), i128(490_000_000n), bytes(RULES), u64(SECONDS + 600), bytes(OP)],
      [transfer(TOKENS.USDC, 500_000_000n), transfer(TOKENS.XLM, 1_900_000_000n)]);
    case "redeem_in_kind": return vault([me, i128(100_000_000n), i128(1n), i128(2n), xdr.ScVal.scvVec([tagged("Free", u32(1)), tagged("Pool", address(POOL), u32(0))]), bytes(OP)]);
    case "request_redeem": return vault([me, i128(100_000_000n), i128(1n), i128(2n), u64(SECONDS + 7 * 86_400), bytes(OP)]);
    case "cancel_redeem": return vault([me, me, bytes(OP)]);
    case "unwind_for_exit": return vault([me, bytes(OP), address(POOL), u32(1)]);
    case "pay_out_former": return vault([me, address(HOLDER)]);
    case "approve": return mandate([me, bytes(RULES)]);
    case "pause": case "revoke_agent": return mandate([me]);
  }
}

const invocation = (t: Tree): xdr.SorobanAuthorizedInvocation => new xdr.SorobanAuthorizedInvocation({
  function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(t.contract).toScAddress(), functionName: t.fn, args: t.args,
  })),
  subInvocations: t.sub.map(invocation),
});
const count = (t: Tree): number => 1 + t.sub.reduce((n, s) => n + count(s), 0);

export function payloadOf(tree: Tree, over: { signer?: string; expiry?: number } = {}): Payload {
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: Address.fromString(over.signer ?? MEMBER).toScAddress(), nonce: 7n, signatureExpirationLedger: over.expiry ?? 2000, signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: invocation(tree),
  });
  const ids = Array<number>(count(tree)).fill(0);
  return {
    networkPassphrase: TESTNET_PASSPHRASE, expiresAt: new Date(NOW + 120_000).toISOString(), expiresLedger: 2000,
    unsignedEntry: entry.toXdr("base64"), contextRuleIds: ids, rpId: "localhost", credentialId: "AQID",
    challenge: authDigest(entry, ids, TESTNET_PASSPHRASE).toString("base64url"),
  };
}
