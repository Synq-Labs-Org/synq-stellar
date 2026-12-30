/**
 * The entries and digests here are built by the Stellar SDK and by the server's own `authDigest`, so these tests compare
 * the browser's independent XDR reading with the real encoder. LOCAL_UNIT: no network, no authenticator.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Invocation, PreparedOperation } from "@sync-stellar/schemas";
import { authDigest } from "../../../packages/identity/src/approval.ts";
import { Address, nativeToScVal, Networks, StrKey, xdr } from "../../../packages/identity/test/sdk.ts";
import { passkeyError, signPrepared, toBase64Url } from "../src/lib/signing.ts";

const TESTNET_ID = "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472";
const contractId = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const MEMBER = contractId(1), MANDATE = contractId(2), TOKEN = contractId(3), RECIPIENT = contractId(4);
const WALLET = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9));

const call: Invocation = {
  contract: MANDATE, function: "deposit",
  args: [
    { name: "member", type: "address", value: MEMBER }, { name: "to", type: "address", value: RECIPIENT },
    { name: "amount", type: "i128", value: "1000000001" }, { name: "hash", type: "bytes32", value: "ab".repeat(32) },
    { name: "n", type: "u32", value: "4294967295" }, { name: "t", type: "u64", value: "18446744073709551615" },
    { name: "owed", type: "i128", value: "-170141183460469231731687303715884105728" }, { name: "from", type: "address", value: WALLET },
  ],
  subInvocations: [{ contract: TOKEN, function: "transfer", args: [{ name: "amount", type: "i128", value: "1000000001" }] }],
};

const scVal = (a: Invocation["args"][number]) => a.type === "address" ? nativeToScVal(Address.fromString(a.value))
  : a.type === "bytes32" ? xdr.ScVal.scvBytes(Buffer.from(a.value, "hex")) : a.type === "bool" ? xdr.ScVal.scvBool(a.value === "true") : a.type === "scval" ? xdr.ScVal.fromXdr(a.value, "base64") : nativeToScVal(BigInt(a.value), { type: a.type });

function node(shown: Omit<Invocation, "subInvocations">, subs: Invocation["subInvocations"] = []): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(shown.contract).toScAddress(), functionName: shown.function, args: shown.args.map(scVal),
    })),
    subInvocations: subs.map((s) => node(s)),
  });
}

interface Signed { call?: Invocation; expiry?: number; passphrase?: string; version?: "sorobanCredentialsAddress" | "sorobanCredentialsAddressV2" }

/** The entry and the digest the server would compute for them. */
function build({ call: signed = call, expiry = 5000, passphrase = Networks.TESTNET, version = "sorobanCredentialsAddress" }: Signed = {}) {
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials[version](new xdr.SorobanAddressCredentials({
      address: Address.fromString(MEMBER).toScAddress(), nonce: -7n, signatureExpirationLedger: expiry, signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: node(signed, signed.subInvocations),
  });
  return { unsignedEntry: entry.toXdr("base64"), payload: authDigest(entry, [2, 2], passphrase).toString("base64url") };
}

function operation(shown: Signed = {}): PreparedOperation {
  const { unsignedEntry, payload } = build(shown);
  return {
    operationId: "33333333-3333-4333-8333-333333333333", kind: "MANDATE_APPROVAL", groupId: "11111111-1111-4111-8111-111111111111",
    networkId: TESTNET_ID, invocation: call, summary: "test", signingPayload: payload, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    rpId: "localhost", allowCredentials: [{ type: "public-key", id: "AQI" }],
    authorization: { unsignedEntry, networkPassphrase: Networks.TESTNET, contextRuleIds: [2, 2] },
  };
}

const get = vi.fn<(options: { publicKey: PublicKeyCredentialRequestOptions }) => Promise<unknown>>();
beforeEach(() => {
  const bytes = new Uint8Array([1, 2]).buffer;
  get.mockReset().mockResolvedValue({ rawId: bytes, response: { clientDataJSON: bytes, authenticatorData: bytes, signature: bytes } });
  vi.stubGlobal("PublicKeyCredential", class {});
  vi.stubGlobal("navigator", { credentials: { get } });
  vi.stubGlobal("location", { hostname: "localhost" });
});
afterEach(() => vi.unstubAllGlobals());

/** The authenticator must never be asked. */
async function refused(prepared: PreparedOperation, reason: RegExp) {
  const failure = await signPrepared(prepared).then(() => null, (error: Error) => error);
  expect(failure?.message).toMatch(reason);
  expect(passkeyError(failure)).toContain("does not match");
  expect(get).not.toHaveBeenCalled();
}

const withArg = (name: string, value: string): Invocation => ({ ...call, args: call.args.map((a) => (a.name === name ? { ...a, value } : a)) });

describe("verifying a prepared operation before signing", () => {
  it.each(["sorobanCredentialsAddress", "sorobanCredentialsAddressV2"] as const)("recomputes the server's digest and signs it (%s)", async (version) => {
    const prepared = operation({ version });
    await signPrepared(prepared);
    const options = get.mock.calls[0]![0].publicKey;
    expect(toBase64Url(options.challenge as Uint8Array)).toBe(prepared.signingPayload);
    expect(options).toMatchObject({ rpId: "localhost", userVerification: "required" });
    expect(options.allowCredentials).toHaveLength(1);
  });

  // In each case the screen is unchanged and the server's entry and payload agree with each other.
  it.each<[string, Invocation, RegExp]>([
    ["amount", withArg("amount", "1000000002"), /argument "amount" differs/],
    ["recipient", withArg("to", TOKEN), /argument "to" differs/],
    ["function", { ...call, function: "withdraw" }, /function differs/],
    ["contract", { ...call, contract: TOKEN }, /contract differs/],
    ["nested transfer", { ...call, subInvocations: [{ ...call.subInvocations[0]!, args: [{ name: "amount", type: "i128", value: "2" }] }] }, /argument "amount" differs/],
    ["extra nested call", { ...call, subInvocations: [...call.subInvocations, ...call.subInvocations] }, /nested calls differ/],
  ])("refuses a changed %s", async (_name, signed, reason) => {
    await refused(operation({ call: signed }), reason);
  });

  it("refuses a changed network", async () => {
    const prepared = operation({ passphrase: Networks.PUBLIC });
    await refused(prepared, /not the digest/);
    await refused({ ...prepared, authorization: { ...prepared.authorization!, networkPassphrase: Networks.PUBLIC } }, /another network/);
    await refused({ ...operation(), networkId: "0".repeat(64) }, /another network/);
  });

  it("refuses a changed or passed expiry", async () => {
    const prepared = operation();
    await refused({ ...prepared, authorization: { ...prepared.authorization!, unsignedEntry: build({ expiry: 9_000_000 }).unsignedEntry } }, /not the digest/);
    await refused({ ...prepared, expiresAt: new Date(Date.now() - 1).toISOString() }, /expired/);
  });

  it("refuses a swapped payload, other rule ids, another relying party and a server that sends nothing to check", async () => {
    const prepared = operation();
    await refused({ ...prepared, signingPayload: "c2lnbi1leGFjdGx5LXRoaXM" }, /not the digest/);
    await refused({ ...prepared, authorization: { ...prepared.authorization!, contextRuleIds: [3, 3] } }, /not the digest/);
    await refused({ ...prepared, authorization: { ...prepared.authorization!, contextRuleIds: [2] } }, /context rules differ/);
    await refused({ ...prepared, rpId: "evil.example" }, /relying party/);
    const bare = { ...prepared };
    delete bare.authorization;
    await refused(bare, /nothing to check/);
  });
});
