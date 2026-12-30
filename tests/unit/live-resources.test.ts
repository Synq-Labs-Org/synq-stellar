/** Checks of scripts/live/resources.ts. Offline: every input here is made up and nothing is read from a network. */
import { describe, expect, it } from "vitest";
import { Address, Keypair, StrKey, xdr } from "../../packages/identity/test/sdk.ts";
import {
  buildTransaction, checkAuth, declare, hostFunction, invocation, prepare, type Build, type Call, type Estimate, type Limits,
} from "../../scripts/live/resources.ts";

const PASSPHRASE = "Test SDF Network ; September 2015";
const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const signer = Keypair.random().publicKey();
const call: Call = { contract: contract(1), fn: "unwind_for_exit", args: [xdr.ScVal.scvU32(1)] };
const entry = (of: Call, address = signer, signature: xdr.ScVal = xdr.ScVal.scvU32(7), expiry = 1_000) => new xdr.SorobanAuthorizationEntry({
  credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
    address: Address.fromString(address).toScAddress(), nonce: 1n, signatureExpirationLedger: expiry, signature })),
  rootInvocation: invocation(of),
});
const key = (n: number) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: Address.fromString(contract(n)).toScAddress(), key: xdr.ScVal.scvU32(n), durability: xdr.ContractDataDurability.persistent })).toXdr("base64");
const limits: Limits = {
  instructions: 400_000_000, memoryBytes: 41_943_040, footprintEntries: 400, diskReadEntries: 200, diskReadBytes: 200_000,
  writeEntries: 200, writeBytes: 132_096, eventBytes: 16_384, txSizeBytes: 132_096,
};
const estimate: Estimate = {
  ledger: 1, error: null, instructions: 100_000_000, memoryBytes: 30_000_000, diskReadBytes: 500, writeBytes: 20_000, eventBytes: 900,
  readOnly: [key(2)], readWrite: [key(3)], restored: 0,
};
const build = (over: Partial<Build> = {}): Build => ({
  passphrase: PASSPHRASE, source: Keypair.random().publicKey(), sequence: "5", call, auth: [entry(call)], signers: [{ address: signer, call }],
  estimate, limits, latestLedger: 100, resourceFee: 50_000_000n, inclusionFee: 1_000_000n, maxFee: 51_000_000n, ...over,
});

describe("signatures cover exactly the expected call", () => {
  const signers = [{ address: signer, call }];
  it("accepts the signed call", () => expect(() => checkAuth([entry(call)], signers, 100)).not.toThrow());
  it.each([
    ["another function", [entry({ ...call, fn: "redeem_in_kind" })], /different call/],
    ["another argument", [entry({ ...call, args: [xdr.ScVal.scvU32(2)] })], /different call/],
    ["another contract", [entry({ ...call, contract: contract(9) })], /different call/],
    ["an added sub-invocation", [entry({ ...call, sub: [{ contract: contract(9), fn: "transfer", args: [] }] })], /different call/],
    ["another signer", [entry(call, Keypair.random().publicKey())], /unexpected signer/],
    ["no signature", [entry(call, signer, xdr.ScVal.scvVoid())], /has not signed/],
    ["an expired signature", [entry(call, signer, xdr.ScVal.scvU32(7), 101)], /expires/],
    ["an extra entry", [entry(call), entry(call)], /2 auth entries/],
    ["no entry", [], /0 auth entries/],
  ])("refuses %s", (_, auth, why) => expect(() => checkAuth(auth, signers, 100)).toThrow(why));
});

describe("limits", () => {
  it("declares the estimate with fixed room over it", () => {
    const { declared, usage } = declare(estimate, limits);
    expect(declared).toEqual({ instructions: 121_000_000, diskReadBytes: 1_574, writeBytes: 23_024 });
    expect(usage).toMatchObject({ footprintEntries: 2, writeEntries: 1, diskReadEntries: 0 });
  });
  it.each([
    ["instructions", { instructions: 340_000_000 }],
    ["memoryBytes", { memoryBytes: 41_943_041 }],
    ["writeBytes", { writeBytes: 120_000 }],
    ["diskReadBytes", { diskReadBytes: 190_000 }],
    ["eventBytes", { eventBytes: 16_385 }],
  ])("refuses %s over the limit and clamps nothing", (name, over) =>
    expect(() => declare({ ...estimate, ...over }, limits)).toThrow(new RegExp(`^${name} \\d+.* is over the network limit`)));
  it("refuses more written entries than the network allows", () =>
    expect(() => declare(estimate, { ...limits, writeEntries: 0 })).toThrow(/writeEntries/));
  it("refuses a failing call, a restore and a repeated key", () => {
    expect(() => declare({ ...estimate, error: "Error(Contract, #1)" }, limits)).toThrow(/itself fails/);
    expect(() => declare({ ...estimate, restored: 1 }, limits)).toThrow(/restored/);
    expect(() => declare({ ...estimate, readWrite: estimate.readOnly }, limits)).toThrow(/listed twice/);
  });
});

describe("the built transaction", () => {
  it("carries exactly the checked call, signatures, footprint and fee", () => {
    const b = build();
    const { tx, declared } = buildTransaction(b);
    const op = tx.operations[0] as { func: xdr.HostFunction; auth: xdr.SorobanAuthorizationEntry[] };
    expect(op.func.toXdr("base64")).toBe(hostFunction(call).toXdr("base64"));
    expect(op.auth.map((a) => a.toXdr("base64"))).toEqual(b.auth.map((a) => a.toXdr("base64")));
    expect(tx.fee).toBe("51000000");
    const envelope = tx.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData: xdr.SorobanTransactionData } } } };
    const data = envelope.v1.tx.ext.sorobanData;
    expect(Number(data.resources.instructions)).toBe(declared.instructions);
    expect(data.resources.footprint.readOnly.map((k) => k.toXdr("base64"))).toEqual(estimate.readOnly);
    expect(data.resources.footprint.readWrite.map((k) => k.toXdr("base64"))).toEqual(estimate.readWrite);
  });
  it("refuses a fee over the caller's ceiling", () => expect(() => buildTransaction(build({ maxFee: 50_999_999n }))).toThrow(/ceiling/));
  it("refuses another network before estimating", async () => {
    const server = { getNetwork: async () => ({ passphrase: "Public Global Stellar Network ; September 2015" }) };
    let estimated = false;
    await expect(prepare({
      ...build(), server: server as never, rpcUrl: "", wasmHash: "00", estimator: async () => { estimated = true; return estimate; },
    })).rejects.toThrow(/the RPC serves/);
    expect(estimated).toBe(false);
  });
});
