/** Real XDR fixtures for older group-vault approvals. Kept separate from helpers.ts so unrelated tests avoid importing packages/identity. */
import type { Invocation, Mandate, PreparedOperation } from "@sync-stellar/schemas";
import { Address, Keypair, nativeToScVal, xdr } from "../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js";
import { authDigest as serverDigest } from "../../../packages/identity/src/approval.ts";
import { TESTNET_NETWORK_ID, TESTNET_PASSPHRASE } from "../src/lib/network.ts";
import { GROUP_WASM_PINS, TOKENS } from "../src/lib/pins.ts";
import { GROUP, HASH } from "./helpers.ts";

const at = (n: number): string => Address.contract(Buffer.alloc(32, n)).toString();
export const MEMBER = at(1);
export const VAULT = at(2);
export const MANDATE = at(3);
export const AUTHORITY = at(4);
export const POOL = at(5);
export const VENUE = at(6);
export const RECEIVER = at(7);
export const STUCK = at(8);
export const OTHER_CONTRACT = at(9);
export const LEGACY_AGENT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 42)).publicKey();
export const LEGACY_CONTRACTS = { vault: VAULT, mandate: MANDATE, authority: AUTHORITY };

export function scValOfArg(arg: Invocation["args"][number]): xdr.ScVal {
  if (arg.type === "address") return Address.fromString(arg.value).toScVal();
  if (arg.type === "bytes32") return xdr.ScVal.scvBytes(Buffer.from(arg.value, "hex"));
  if (arg.type === "bool") return xdr.ScVal.scvBool(arg.value === "true");
  if (arg.type === "scval") return xdr.ScVal.fromXdr(arg.value, "base64");
  if (arg.type === "u32") return xdr.ScVal.scvU32(Number(arg.value));
  if (arg.type === "u64") return nativeToScVal(BigInt(arg.value), { type: "u64" });
  return nativeToScVal(BigInt(arg.value), { type: "i128" });
}

function toAuthorized(node: Omit<Invocation, "subInvocations">, sub: xdr.SorobanAuthorizedInvocation[] = []): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(node.contract).toScAddress(),
      functionName: node.function,
      args: node.args.map(scValOfArg),
    })),
    subInvocations: sub,
  });
}

/** Builds a real SorobanAuthorizationEntry and digest matching `invocation`. */
export function signedFor(invocation: Invocation, signer = MEMBER, expiryLedger = 2000) {
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: Address.fromString(signer).toScAddress(), nonce: 7n, signatureExpirationLedger: expiryLedger, signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: toAuthorized(invocation, invocation.subInvocations.map((s) => toAuthorized(s))),
  });
  const contextRuleIds = Array<number>(1 + invocation.subInvocations.length).fill(0);
  return {
    authorization: { networkPassphrase: TESTNET_PASSPHRASE, unsignedEntry: entry.toXdr("base64"), contextRuleIds },
    signingPayload: serverDigest(entry, contextRuleIds, TESTNET_PASSPHRASE).toString("base64url"),
    rpId: "localhost",
    credentialId: "AQID",
    allowCredentials: [{ type: "public-key" as const, id: "AQID" }],
  };
}

function legacyInstance(address: string, wasmHash: string, storage: [string, xdr.ScVal][]): string {
  return xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
    ext: xdr.ExtensionPoint.v0(),
    contract: Address.fromString(address).toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent,
    val: xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(wasmHash, "hex")),
      storage: storage.map(([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(k)]), val })),
    })),
  })).toXdr("base64");
}

const addrMap = (fields: Record<string, string>) => xdr.ScVal.scvMap(
  Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: Address.fromString(fields[k]!).toScVal() })),
);

/** Valid JSON-RPC getLedgerEntries response for an older group's vault, mandate and authority. */
export function legacyNodeEntries(c = LEGACY_CONTRACTS, over: {
  vaultCode?: string; mandateCode?: string; authorityCode?: string;
  vaultLinks?: Record<string, string>; mandateLinks?: Record<string, string>; authorityLinks?: [string, string];
} = {}) {
  return {
    jsonrpc: "2.0",
    id: 1,
    result: {
      entries: [
        { xdr: legacyInstance(c.vault, over.vaultCode ?? GROUP_WASM_PINS.vault, [["Config", addrMap(over.vaultLinks ?? { mandate: c.mandate, authority: c.authority, asset: TOKENS.USDC })]]) },
        { xdr: legacyInstance(c.mandate, over.mandateCode ?? GROUP_WASM_PINS.mandate, [["Config", addrMap(over.mandateLinks ?? { vault: c.vault, authority: c.authority, asset: TOKENS.USDC })]]) },
        { xdr: legacyInstance(c.authority, over.authorityCode ?? GROUP_WASM_PINS.authority, [
          ["Mandate", Address.fromString((over.authorityLinks ?? [c.mandate, c.vault])[0]).toScVal()],
          ["Vault", Address.fromString((over.authorityLinks ?? [c.mandate, c.vault])[1]).toScVal()],
        ]) },
      ],
    },
  };
}

export function legacyMandate(deadlineMs: number, state: Mandate["state"] = "AWAITING_APPROVAL"): Mandate {
  const sec = String(Math.floor(deadlineMs / 1000));
  return {
    id: HASH, groupId: GROUP, version: 3, state, summary: `Mandate version 3\nMandate hash: ${HASH}`, createdAt: "2026-12-23T10:00:00.000Z",
    params: {
      version: 3, groupId: HASH, networkId: TESTNET_NETWORK_ID, vault: VAULT, authority: AUTHORITY, asset: TOKENS.USDC,
      members: [MEMBER], pools: [{ pool: POOL, wasmHash: HASH, maxExposureBps: 5000 }], debt: null,
      minLiquidBps: 2000, maxAction: "1000000001", maxPeriodSpend: "5000000000", periodSecs: "86400", agentBudget: "50000000",
      agent: LEGACY_AGENT, agentExpiresAt: sec, oracleMaxAge: "300", oracleMaxDevBps: 200, approvalDeadline: sec, expiresAt: sec, termsHash: HASH,
    },
    terms: { schema: 1, objective: "INCOME", horizonDays: 90, maxExitDays: 7, assets: [TOKENS.USDC], protocols: ["blend"], sourceMessageIds: [] },
  };
}

export function legacyPrepared(expiresMs: number, extra: Partial<PreparedOperation> = {}, signer = MEMBER): PreparedOperation {
  const invocation: Invocation = extra.invocation ?? {
    contract: MANDATE, function: "approve", subInvocations: [],
    args: [{ name: "member", type: "address", value: signer }, { name: "hash", type: "bytes32", value: HASH }],
  };
  const signed = extra.authorization ? {} : signedFor(invocation, signer);
  return {
    operationId: "33333333-3333-4333-8333-333333333333", kind: "MANDATE_APPROVAL", groupId: GROUP, networkId: TESTNET_NETWORK_ID,
    invocation,
    summary: `Approve as ${signer}\nMandate hash: ${HASH}\nLargest single action: 100.0000001 (1000000001 atoms at 7 decimals)`,
    signingPayload: "c2lnbi1leGFjdGx5LXRoaXM", expiresAt: new Date(expiresMs).toISOString(),
    ...signed,
    ...extra,
  };
}
