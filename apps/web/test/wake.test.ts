/** What a member's wallet or passkey is asked to sign to wake old data. */
import { describe, expect, it, vi } from "vitest";
import { Account, Address, Keypair, Networks, Operation, SorobanDataBuilder, StrKey, TransactionBuilder, XdrLargeInt, xdr } from "@stellar/stellar-sdk";
import type { WakePayment } from "@sync-stellar/schemas";
import { TOKENS } from "../src/lib/pins.ts";
import { authDigest, decodeEntry, toBase64Url } from "../src/lib/signing.ts";
import { checkWakePayment, readWakeRestore, wakeCostLine } from "../src/lib/wake.ts";

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const key = (n: number) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: Address.fromString(contract(9)).toScAddress(), key: xdr.ScVal.scvU32(n), durability: xdr.ContractDataDurability.persistent }));
const wallet = Keypair.random().publicKey();
const keys = [key(0), key(1)].map((k) => k.toXdr("base64"));

const restore = (options: { source?: string; entries?: xdr.LedgerKey[]; fee?: string; readOnly?: boolean } = {}) => {
  const data = new SorobanDataBuilder().setReadWrite(options.entries ?? [key(0), key(1)]).setResourceFee(1000n);
  if (options.readOnly) data.setReadOnly([key(5)]);
  return new TransactionBuilder(new Account(options.source ?? wallet, "1"), { fee: options.fee ?? "100", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.restoreFootprint({})).setSorobanData(data.build()).setTimeout(300).build();
};

describe("a linked wallet's restore", () => {
  const expected = { source: wallet, keys };

  it("is read from the bytes, with the fee it bids", () => {
    expect(readWakeRestore(restore().toXdr(), expected)).toBe(1100n);
    expect(readWakeRestore(restore({ entries: [key(1)] }).toXdr(), expected)).toBe(1100n);
  });

  it.each([
    ["from another account", restore({ source: Keypair.random().publicKey() })],
    ["of another entry", restore({ entries: [key(7)] })],
    ["of one entry twice", restore({ entries: [key(0), key(0)] })],
    ["that also reads an entry", restore({ readOnly: true })],
    ["above 1.5 XLM", restore({ fee: "16000000" })],
    ["that is another operation", new TransactionBuilder(new Account(wallet, "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.bumpSequence({ bumpTo: "9" })).setTimeout(300).build()],
  ])("is refused %s", (_name, tx) => {
    expect(() => readWakeRestore(tx.toXdr(), expected)).toThrow("PAYLOAD_MISMATCH");
  });

  it("is refused once signed", () => {
    const tx = restore();
    tx.sign(Keypair.random());
    expect(() => readWakeRestore(tx.toXdr(), expected)).toThrow("PAYLOAD_MISMATCH");
  });
});

const account = contract(3);
const recipient = Keypair.random().publicKey();

async function payment(change: { token?: string; from?: string; to?: string; atoms?: bigint; shown?: Partial<WakePayment> } = {}): Promise<WakePayment> {
  const args = [new Address(change.from ?? account).toScVal(), new Address(change.to ?? recipient).toScVal(), new XdrLargeInt("i128", change.atoms ?? 700_000n).toScVal()];
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: Address.fromString(account).toScAddress(), nonce: 5n, signatureExpirationLedger: 100, signature: xdr.ScVal.scvVoid() })),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(change.token ?? TOKENS.XLM).toScAddress(), functionName: "transfer", args })),
      subInvocations: [] }),
  }).toXdr("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return {
    operationId: "0e4b8a52-6d1c-4f0e-9a57-0b7c5f0f3a11", payStroops: "700000", payAsset: "XLM", payAtoms: "700000", maxStroops: "15000000", recipient, keys,
    signingPayload: toBase64Url(await authDigest(decodeEntry(entry), [0])), credentialId: "Y3JlZA", expiresAt: new Date(Date.now() + 60_000).toISOString(),
    rpId: "localhost", allowCredentials: [{ type: "public-key", id: "Y3JlZA" }],
    authorization: { unsignedEntry: entry, networkPassphrase: Networks.TESTNET, contextRuleIds: [0] }, ...change.shown,
  };
}

describe("an account's payment for a restore", () => {
  vi.stubGlobal("location", { hostname: "localhost" });

  it("is the passkey's challenge only when it is the one transfer shown", async () => {
    expect(await checkWakePayment(await payment(), account)).toMatchObject({ rpId: "localhost" });
  });

  it.each([
    ["to someone else", { to: contract(4) }],
    ["from another account", { from: contract(4) }],
    ["of another token", { token: contract(4) }],
    ["of more than shown", { atoms: 700_001n }],
    ["of more than 1.5 XLM", { atoms: 16_000_000n, shown: { payAtoms: "16000000", payStroops: "16000000" } }],
    ["with another payload", { shown: { signingPayload: "AAAA" } }],
  ] as const)("is refused %s", async (_name, change) => {
    await expect(checkWakePayment(await payment(change), account)).rejects.toThrow("PAYLOAD_MISMATCH");
  });

  it("says what it costs and the most it can", () => {
    expect(wakeCostLine("765928")).toBe("Waking old data costs about 0.0765928 XLM. Never more than 1.5.");
  });
});
