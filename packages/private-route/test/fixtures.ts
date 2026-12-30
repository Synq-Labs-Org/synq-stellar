import { Address, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import type { AssetGroup } from "@sync-stellar/asset-groups";
import { invocationOf, oneTimeKey, XLM_CONTRACT, type Prepared, type RouteContext } from "../src/index.ts";

export const PASSPHRASE = "Test SDF Network ; September 2015";
export const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
export const seed = (n: number) => Buffer.alloc(32, n);
export const me = oneTimeKey(seed(1));
export const relayer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9));
export const HASHES = { mandate: "a".repeat(64), authority: "b".repeat(64), vault: "c".repeat(64) };
export const CIRCLE = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
export const GROUP: AssetGroup = {
  groupId: "g", chainGroupId: "1".repeat(64), mode: "XLM_ONLY", interfaceVersion: 1, registryVersion: 1, usdc: CIRCLE, xlm: XLM_CONTRACT,
  founders: [], pricedAllowed: false, addresses: { mandate: contract(2), authority: contract(3), vault: contract(4) }, hashes: HASHES, ready: true,
};
export const CONTEXT: RouteContext = { groupCode: HASHES, privatePool: { address: contract(7), wasmHash: "d".repeat(64) } };

interface Node { contract: string; fn: string; args: readonly xdr.ScVal[]; sub?: readonly Node[] }
const tree = (node: Node): xdr.SorobanAuthorizedInvocation => new xdr.SorobanAuthorizedInvocation({
  function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(node.contract).toScAddress(), functionName: node.fn, args: [...node.args],
  })),
  subInvocations: (node.sub ?? []).map(tree),
});
/** What a node records for `address` to sign. */
export const recorded = (address: string, node: Node, expiry = 0): xdr.SorobanAuthorizationEntry => new xdr.SorobanAuthorizationEntry({
  credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(new xdr.SorobanAddressCredentials({
    address: Address.fromString(address).toScAddress(), nonce: 5n, signatureExpirationLedger: expiry, signature: xdr.ScVal.scvVoid(),
  })),
  rootInvocation: tree(node),
});
export const recordedFor = (p: Prepared) => [recorded(me.publicKey(), invocationOf(p))];
