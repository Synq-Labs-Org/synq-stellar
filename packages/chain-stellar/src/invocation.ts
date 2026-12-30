import { Address, xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";

/** One node of an authorization tree. `sub` is ordered and must match exactly. */
export interface Invocation {
  readonly contract: string;
  readonly fn: string;
  readonly args: readonly xdr.ScVal[];
  readonly sub?: readonly Invocation[];
}

/** `address` is who authorizes. The transaction source address stands for source-account credentials. */
export interface ExpectedAuth {
  readonly address: string;
  readonly invocation: Invocation;
}

export interface WireInvocation { contract: string; fn: string; args: string[]; sub: WireInvocation[] }
export interface WireAuth { address: string; invocation: WireInvocation }

export function toWire(node: Invocation): WireInvocation {
  return { contract: node.contract, fn: node.fn, args: node.args.map((a) => a.toXdr("base64")), sub: (node.sub ?? []).map(toWire) };
}

export function fromXdrInvocation(node: xdr.SorobanAuthorizedInvocation): WireInvocation {
  const fn = node.function;
  // Contract creation inside an authorization tree is never expected by this application.
  if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn") throw new Refusal("AUTH_UNEXPECTED_FUNCTION_TYPE");
  return {
    contract: Address.fromScAddress(fn.contractFn.contractAddress).toString(),
    fn: fn.contractFn.functionName.toString(),
    args: fn.contractFn.args.map((a) => a.toXdr("base64")),
    sub: node.subInvocations.map(fromXdrInvocation),
  };
}

export function credentialsOf(entry: xdr.SorobanAuthorizationEntry): xdr.SorobanAddressCredentials | null {
  const credentials = entry.credentials;
  switch (credentials.type) {
    case "sorobanCredentialsSourceAccount": return null;
    case "sorobanCredentialsAddress": return credentials.address;
    case "sorobanCredentialsAddressV2": return credentials.addressV2;
    default: throw new Refusal("AUTH_UNSUPPORTED_CREDENTIALS");
  }
}

export function decodeAuth(entry: xdr.SorobanAuthorizationEntry, source: string): WireAuth {
  const credentials = credentialsOf(entry);
  return {
    address: credentials ? Address.fromScAddress(credentials.address).toString() : source,
    invocation: fromXdrInvocation(entry.rootInvocation),
  };
}

/** Deterministic JSON: object keys are sorted, so values survive a round trip through jsonb. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);
}

/** The recorded entries must be exactly the expected ones: none extra, none missing, none different. */
export function assertExactAuth(actual: readonly xdr.SorobanAuthorizationEntry[], expected: readonly WireAuth[], source: string): void {
  const got = actual.map((entry) => stableJson(decodeAuth(entry, source))).sort();
  const want = expected.map(stableJson).sort();
  if (got.length !== want.length || got.some((value, i) => value !== want[i])) {
    throw new Refusal("AUTH_MISMATCH", { expectedEntries: String(want.length), actualEntries: String(got.length) });
  }
}
