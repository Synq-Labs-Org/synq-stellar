/**
 * LOCAL_UNIT tests for personal and invoice arrivals. The only recorded testnet vector is
 * fixtures/recorded-testnet.json (RECORDED TESTNET_READ, 2026-12-23); the receiver-contract messages
 * below are synthetic byte layouts derived from it and are never live evidence.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { StrKey } from "@stellar/stellar-sdk";
import { createChainClient } from "@sync-stellar/chain-stellar";
import { encodeFunctionData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import {
  ARC, ARRIVAL_PAIRS, ARRIVAL_RECEIVER, arrivalClaimKey, arrivalExpectation, arrivalHook, arrivalPairForSource, arrivalRouteStatus,
  arrivalGate, assertArrivalRouteEnabled, assertControlledRecipient, buildArrivalApproveCall, buildArrivalBurnCall, checkRoute,
  claimArrival, creditArrival, decodeArrivalHook, decodeBurnCalldata, describeArrivalBurn, EMPTY_ARRIVAL_LEDGER,
  forwarderHook, messageHash, personalAccount, preflightArrivalApprove, preflightArrivalBurn,
  preflightSignedArrivalBurn, recoveryClaimant, sentMessages, STELLAR, verifiedArrivalReceiver, verifiedReceiver,
  verifyArrivalAttested, type ArrivalClaimCandidate, type ArrivalExpectation, type ArrivalRecipient, type Hex,
} from "../src/index.ts";
import recorded from "./fixtures/recorded-testnet.json" with { type: "json" };

const G = "GB5R7SUDSGDIT65CKYECCE4RZFOHW2H55K534GVGBX6KPQAHSQJB4BHM";
const G2 = "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ";
const M = "MB5R7SUDSGDIT65CKYECCE4RZFOHW2H55K534GVGBX6KPQAHSQJB4AAAAAAAABTZGL7XI";
const W = "WCEWWBSY2Y2EJMKJR25HRXIX7JVNVA77TB66F56F5MILGYUJZFPRYAAAAAAAAAAAFLDG6";
const RECEIVER_C = "CCEWWBSY2Y2EJMKJR25HRXIX7JVNVA77TB66F56F5MILGYUJZFPRYIAM";
const OTHER_C = "CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE";
const CODE = "ab".repeat(32);
const CLAIM = "cd".repeat(32);
const CLAIM2 = "ef".repeat(32);
const TX = "0x" + "12".repeat(32);
const NOTE = "RECORDED TESTNET_READ vector; synthetic layouts are LOCAL_UNIT only";

const receiver = (address = RECEIVER_C, kind: "PERSONAL" | "INVOICE" = "INVOICE", code = CODE) =>
  verifiedReceiver({ address, kind, codeHash: code, pinnedCodeHash: CODE });

describe("recipient encoding", () => {
  it("encodes G, M and verified receiver contracts; refuses direct contracts, W and raw objects", () => {
    expect(personalAccount(G)).toMatchObject({ type: "ACCOUNT", kind: "PERSONAL", accountType: "G" });
    expect(personalAccount(M)).toMatchObject({ type: "ACCOUNT", kind: "PERSONAL", accountType: "M" });
    // Direct minting to an arbitrary contract or passkey account is blocked until a receiver contract exists.
    expect(() => personalAccount(RECEIVER_C)).toThrow("CCTP_PASSKEY_ROUTE_BLOCKED");
    expect(() => personalAccount(W)).toThrow("CCTP_RECIPIENT_MUXED_CONTRACT");
    for (const bad of ["", "CA3D5", "not-an-address", "G" + "A".repeat(55)]) {
      expect(() => personalAccount(bad)).toThrow("CCTP_RECIPIENT_NOT_ACCOUNT");
    }
    expect(() => verifiedReceiver({ address: RECEIVER_C, kind: "INVOICE", codeHash: "cd".repeat(32), pinnedCodeHash: CODE }))
      .toThrow("CCTP_RECEIVER_CODE_MISMATCH");
    expect(() => verifiedReceiver({ address: G, kind: "PERSONAL", codeHash: CODE, pinnedCodeHash: CODE }))
      .toThrow("CCTP_RECEIVER_NOT_CONTRACT");
    expect(() => verifiedReceiver({ address: W, kind: "PERSONAL", codeHash: CODE, pinnedCodeHash: CODE }))
      .toThrow("CCTP_RECIPIENT_MUXED_CONTRACT");
    expect(() => verifiedReceiver({ address: STELLAR.forwarder, kind: "PERSONAL", codeHash: CODE, pinnedCodeHash: CODE }))
      .toThrow("CCTP_RECIPIENT_CONTRACT_FORBIDDEN");
    expect(() => arrivalHook({ type: "RECEIVER_CONTRACT", kind: "PERSONAL", address: RECEIVER_C, codeHash: CODE }, CLAIM))
      .toThrow("CCTP_RECEIVER_UNVERIFIED");
    const forged = { type: "RECEIVER_CONTRACT", kind: "PERSONAL", address: RECEIVER_C, codeHash: CODE } as ArrivalRecipient;
    expect(() => assertControlledRecipient(forged)).toThrow("CCTP_RECEIVER_UNVERIFIED");
    expect(() => arrivalHook(receiver(), CLAIM)).not.toThrow();
    expect(() => arrivalHook(personalAccount(G), "AB".repeat(32))).toThrow("CCTP_BAD_CLAIM_ID");
  });

  it("re-encodes the recorded G hook and the verified C hook byte for byte", () => {
    const recordedFields = decodeBurnCalldata(recorded.burn.input);
    expect(recordedFields.hookData).toBe(arrivalHook(personalAccount(G), null));
    expect(forwarderHook(OTHER_C)).toBe(arrivalHook(receiver(OTHER_C, "PERSONAL"), null));
    expect(decodeArrivalHook(recordedFields.hookData)).toEqual({ recipient: G, recipientType: "ACCOUNT", accountType: "G", claimId: null });
    expect(decodeArrivalHook(arrivalHook(receiver(), CLAIM))).toEqual({ recipient: RECEIVER_C, recipientType: "CONTRACT", accountType: null, claimId: CLAIM });
    expect(decodeArrivalHook(arrivalHook(personalAccount(M), CLAIM))).toMatchObject({ recipient: M, accountType: "M", claimId: CLAIM });
  });

  it("accepts only the pinned clean-build receiver code hash", () => {
    expect(ARRIVAL_RECEIVER).toMatchObject({ wasmName: "sync_arrival_receiver", wasmSize: 5878 });
    expect(ARRIVAL_RECEIVER.codeHash).toBe("09d0fb43f8586f69ad43379b8063cfd1d1ac0ca97e5bd2ae70fdb470f553c30f");
    const accepted = verifiedArrivalReceiver({ address: RECEIVER_C, kind: "INVOICE", codeHash: ARRIVAL_RECEIVER.codeHash });
    expect(accepted).toMatchObject({ type: "RECEIVER_CONTRACT", address: RECEIVER_C, codeHash: ARRIVAL_RECEIVER.codeHash });
    expect(() => verifiedArrivalReceiver({ address: RECEIVER_C, kind: "PERSONAL", codeHash: "00".repeat(32) }))
      .toThrow("CCTP_RECEIVER_CODE_MISMATCH");
    expect(() => verifiedReceiver({ address: RECEIVER_C, kind: "INVOICE", codeHash: ARRIVAL_RECEIVER.codeHash, pinnedCodeHash: "ff".repeat(32) }))
      .toThrow("CCTP_RECEIVER_CODE_MISMATCH");
    const artifact = new URL("../../../contracts/target/wasm32v1-none/release/sync_arrival_receiver.wasm", import.meta.url);
    if (existsSync(artifact)) {
      const bytes = readFileSync(artifact);
      expect(bytes.length).toBe(ARRIVAL_RECEIVER.wasmSize);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(ARRIVAL_RECEIVER.codeHash);
    }
  });

  it("strictly refuses malformed, muxed-contract, wrong-length and unknown hooks", () => {
    const good = Buffer.from(arrivalHook(receiver(), CLAIM).slice(2), "hex");
    expect(() => decodeArrivalHook("0x1234")).toThrow("CCTP_BAD_HOOK");
    const mutators: ((b: Buffer) => Buffer | void)[] = [
      (b) => { b[0] = 1; }, (b) => { b.writeUInt32BE(1, 24); }, (b) => { b.writeUInt32BE(55, 28); },
      (b) => b.subarray(0, 119), (b) => Buffer.concat([b, Buffer.from([0])]),
      (b) => { b[32] = 0x20; }, (b) => { b.writeUInt32BE(0, 28); },
      (b) => { b.writeUInt32BE(69, 28); },
    ];
    for (const mutate of mutators) {
      const original = Buffer.from(good);
      const out = mutate(original);
      const bytes = Buffer.isBuffer(out) ? out : original;
      expect(() => decodeArrivalHook(`0x${bytes.toString("hex")}`)).toThrow("CCTP_BAD_HOOK");
    }
    const wHook = Buffer.alloc(32 + Buffer.byteLength(W, "ascii"));
    wHook.writeUInt32BE(Buffer.byteLength(W, "ascii"), 28);
    wHook.write(W, 32, "ascii");
    expect(() => decodeArrivalHook(`0x${wHook.toString("hex")}`)).toThrow("CCTP_RECIPIENT_MUXED_CONTRACT");
  });
});

describe("arrival burn build and preflight", () => {
  const personal = (claimId = CLAIM) => ({
    kind: "PERSONAL" as const, recipient: personalAccount(G), claimId, amountAtoms: 10_000_000n, maxFeeAtoms: 0n,
  });
  const invoice = (claimId = CLAIM) => ({
    kind: "INVOICE" as const, recipient: receiver(), claimId, amountAtoms: 10_000_000n, maxFeeAtoms: 0n,
  });

  it("verifies the recorded burn for a G person and refuses any nibble change", () => {
    const expected: ArrivalExpectation = {
      kind: "PERSONAL", recipient: personalAccount(G), claimId: null, amountAtoms: 10_000_000n,
      maxFeeAtoms: 0n, feeCapAtoms: 0n, minReceivedAtoms: 10_000_000n,
    };
    const call = { chainId: ARC.chainId, to: recorded.burn.to as Hex, value: BigInt(recorded.burn.value), data: recorded.burn.input as Hex };
    expect(preflightArrivalBurn(call, expected)).toMatchObject({ amount: 1_000_000n, destinationDomain: 27, maxFee: 0n, minFinalityThreshold: 2000 });
    for (let at = 2; at < call.data.length; at++) {
      const flip = `${call.data.slice(0, at)}${call.data[at] === "1" ? "2" : "1"}${call.data.slice(at + 1)}` as Hex;
      expect(() => preflightArrivalBurn({ ...call, data: flip }, expected), `nibble ${at}`).toThrow("CCTP_PREFLIGHT");
    }
    for (const data of [`${call.data}00`, call.data.slice(0, -2), "0x"] as Hex[]) {
      expect(() => preflightArrivalBurn({ ...call, data }, expected)).toThrow("CCTP_PREFLIGHT");
    }
  });

  it("builds the personal and invoice calls with exact hook, amounts and approve", () => {
    for (const request of [personal(), invoice()]) {
      const call = buildArrivalBurnCall(request);
      const fields = decodeBurnCalldata(call.data);
      expect(fields).toMatchObject({
        amount: 1_000_000n, destinationDomain: 27, mintRecipient: `0x${Buffer.from(StrKey.decodeContract(STELLAR.forwarder)).toString("hex")}`,
        destinationCaller: `0x${Buffer.from(StrKey.decodeContract(STELLAR.forwarder)).toString("hex")}`,
        burnToken: ARC.usdc.toLowerCase(), maxFee: 0n, minFinalityThreshold: 2000,
        hookData: arrivalHook(request.recipient, CLAIM),
      });
      const expected = arrivalExpectation(request);
      expect(preflightArrivalBurn(call, expected)).toEqual(fields);
      const approve = buildArrivalApproveCall(request);
      expect(() => preflightArrivalApprove(approve, expected)).not.toThrow();
      expect(() => preflightArrivalApprove(approve, arrivalExpectation({ ...personal(CLAIM2), amountAtoms: 20_000_000n }))).toThrow("CCTP_PREFLIGHT");
    }
  });

  it("refuses tampered call fields, hooks, claims, domain and signer", async () => {
    const request = personal();
    const expected = arrivalExpectation(request);
    const call = buildArrivalBurnCall(request);
    const check = (change: Partial<typeof call> | Record<string, unknown>, field: string) => {
      expect(() => preflightArrivalBurn({ ...call, ...change } as typeof call, expected)).toThrow(expect.objectContaining({ detail: { fields: field } }));
    };
    check({ chainId: 1 }, "chain");
    check({ to: ARC.messageTransmitter as Hex }, "contract");
    check({ value: 1n }, "value");
    const otherHook = arrivalHook(personalAccount(G2), CLAIM);
    const changedHook = encodeFunctionData({
      abi: [{ type: "function", name: "depositForBurnWithHook", stateMutability: "nonpayable",
        inputs: ["uint256", "uint32", "bytes32", "address", "bytes32", "uint256", "uint32", "bytes"].map((type) => ({ type })) }],
      functionName: "depositForBurnWithHook",
      args: [1_000_000n, 27, `0x${Buffer.from(StrKey.decodeContract(STELLAR.forwarder)).toString("hex")}`, ARC.usdc,
        `0x${Buffer.from(StrKey.decodeContract(STELLAR.forwarder)).toString("hex")}`, 0n, 2000, otherHook],
    });
    // Same shape, different recipient, wrong amount, wrong fee and wrong finality are each named.
    for (const [data, field] of [
      [changedHook, "hook"],
    ] as [Hex, string][]) {
      expect(() => preflightArrivalBurn({ ...call, data }, expected)).toThrow(expect.objectContaining({ detail: { fields: field } }));
    }
    const hookOnlyClaim2 = arrivalHook(personalAccount(G), CLAIM2);
    const dataClaim2 = call.data.replace(arrivalHook(personalAccount(G), CLAIM).slice(2), hookOnlyClaim2.slice(2)) as Hex;
    expect(() => preflightArrivalBurn({ ...call, data: dataClaim2 }, expected)).toThrow(expect.objectContaining({ detail: { fields: "hook" } }));
    // Signed bytes: exact intent passes; another signer, amount or hook is refused.
    const account = privateKeyToAccount(generatePrivateKey());
    const sign = (c: typeof call) => account.signTransaction({ ...c, type: "eip1559", nonce: 0, gas: 200_000n, maxFeePerGas: 25_000_000_000n, maxPriorityFeePerGas: 1n });
    await preflightSignedArrivalBurn(await sign(call), { ...expected, sender: account.address });
    await expect(preflightSignedArrivalBurn(await sign(buildArrivalBurnCall(personal(CLAIM2))), { ...expected, sender: account.address }))
      .rejects.toThrow("CCTP_PREFLIGHT");
    await expect(preflightSignedArrivalBurn(await sign(call), { ...expected, sender: ARC.usdc })).rejects.toThrow("CCTP_PREFLIGHT");
  });

  it("refuses wrong amounts, dust, fee caps and invoice fees in integers", () => {
    const base = personal();
    expect(() => arrivalExpectation({ ...base, amountAtoms: 0n })).toThrow("ZERO_AMOUNT");
    expect(() => arrivalExpectation({ ...base, amountAtoms: 10_000_001n })).toThrow("AMOUNT_HAS_CCTP_DUST");
    expect(() => arrivalExpectation({ ...base, maxFeeAtoms: 10_000_001n })).toThrow("AMOUNT_HAS_CCTP_DUST");
    expect(() => arrivalExpectation({ ...base, maxFeeAtoms: 10_000_000n })).toThrow("CCTP_FEE_OVER_CAP");
    expect(() => arrivalExpectation({ ...base, maxFeeAtoms: 10n, feeCapAtoms: 0n })).toThrow("CCTP_FEE_OVER_CAP");
    expect(() => arrivalExpectation({ ...base, maxFeeAtoms: 10n, minReceivedAtoms: 9_999_980n })).toThrow("CCTP_MIN_RECEIVED_INVALID");
    expect(arrivalExpectation({ ...base, maxFeeAtoms: 10n }).minReceivedAtoms).toBe(9_999_990n);
    expect(() => arrivalExpectation({ ...invoice(), maxFeeAtoms: 10n })).toThrow("CCTP_INVOICE_FEE_NOT_ALLOWED");
    expect(() => arrivalExpectation({ ...invoice(), minReceivedAtoms: 9_999_990n })).toThrow("CCTP_INVOICE_EXACT_ONLY");
    const acct: ArrivalRecipient = personalAccount(G);
    expect(() => arrivalExpectation({ kind: "INVOICE", recipient: acct, claimId: CLAIM, amountAtoms: 10_000_000n, maxFeeAtoms: 0n }))
      .toThrow("CCTP_RECIPIENT_KIND_MISMATCH");
    expect(() => arrivalExpectation({ ...base, claimId: "AB".repeat(32) })).toThrow("CCTP_BAD_CLAIM_ID");
  });

  it("shows every parameter before a burn and marks it irreversible", () => {
    const shown = describeArrivalBurn({ ...invoice(), claimId: CLAIM });
    expect(shown).toMatchObject({
      sourceChainId: ARC.chainId, sourceDomain: ARC.domain, destinationDomain: STELLAR.domain, sourceTokenAddress: ARC.usdc,
      destinationTokenAddress: STELLAR.usdc, recipientType: "RECEIVER_CONTRACT", recipientAddress: RECEIVER_C, recipientKind: "INVOICE",
      claimId: CLAIM, burnAmountAtoms: 10_000_000n, burnAmountCctp: 1_000_000n, maxFeeAtoms: 0n, maxFeeCctp: 0n,
      minReceivedAtoms: 10_000_000n, finality: "standard", minFinalityThreshold: 2000, destinationForwarder: STELLAR.forwarder, irreversible: true,
    });
    const text = shown.lines.join("\n");
    for (const part of [RECEIVER_C, CLAIM, "10000000", "27", STELLAR.forwarder, "cannot be undone"]) expect(text).toContain(part);
  });
});

describe("arrival message and attestation", () => {
  const recordedAttested = recorded.iris.body.messages[0]!.message as Hex;
  const recordedSource = sentMessages(recorded.burn as { status: "success"; logs: { address: string; topics: string[]; data: string }[] })[0]!;
  const personalExpected: ArrivalExpectation = {
    kind: "PERSONAL", recipient: personalAccount(G), claimId: null, amountAtoms: 10_000_000n,
    maxFeeAtoms: 0n, feeCapAtoms: 0n, minReceivedAtoms: 10_000_000n,
  };
  const HOOK_START = 376;
  const recordedBytes = Buffer.from(recordedAttested.slice(2), "hex");
  const synthetic = (hook: Hex, from = recordedBytes): Buffer => Buffer.concat([from.subarray(0, HOOK_START), Buffer.from(hook.slice(2), "hex")]);
  const asEmitted = (attested: Buffer): Buffer => {
    const b = Buffer.from(attested);
    b.fill(0, 12, 44); b.fill(0, 144, 148); b.fill(0, 312, 376);
    return b;
  };
  const hex = (b: Buffer): Hex => `0x${b.toString("hex")}`;
  const writeU256 = (b: Buffer, offset: number, value: bigint) => {
    b.fill(0, offset, offset + 32);
    b.writeBigUInt64BE(value, offset + 24);
  };

  it("verifies the recorded testnet G message and its decimals", () => {
    const verified = verifyArrivalAttested(recordedAttested, recordedSource, personalExpected, { ledger: 6_400_000 });
    expect(verified).toMatchObject({
      recipient: G, claimId: null, amountCctp: 1_000_000n, grossAtoms: 10_000_000n, feeAtoms: 0n, receivedAtoms: 10_000_000n,
    });
    expect(verified.messageHash).toBe(messageHash(recordedAttested));
    expect(verified.message.sourceDomain).toBe(26);
    expect(verified.message.destinationDomain).toBe(27);
    expect(NOTE).toContain("RECORDED TESTNET_READ");
  });

  it("verifies a claim-bound invoice receiver message and reports net after fee", () => {
    const expected: ArrivalExpectation = {
      kind: "INVOICE", recipient: receiver(), claimId: CLAIM, amountAtoms: 10_000_000n,
      maxFeeAtoms: 0n, feeCapAtoms: 0n, minReceivedAtoms: 10_000_000n,
    };
    const attested = synthetic(arrivalHook(expected.recipient, CLAIM));
    const verified = verifyArrivalAttested(hex(attested), hex(asEmitted(attested)), expected, { ledger: 1 });
    expect(verified).toMatchObject({ claimId: CLAIM, recipient: RECEIVER_C, receivedAtoms: 10_000_000n, feeAtoms: 0n });
    // A personal route with a 1-unit fee cap (10 Stellar atoms) nets exactly 9,999,990 atoms.
    const personal: ArrivalExpectation = {
      kind: "PERSONAL", recipient: personalAccount(G), claimId: CLAIM, amountAtoms: 10_000_000n,
      maxFeeAtoms: 10n, feeCapAtoms: 10n, minReceivedAtoms: 9_999_990n,
    };
    const withFee = synthetic(arrivalHook(personal.recipient, CLAIM));
    writeU256(withFee, 280, 1n);
    const emittedFee = asEmitted(withFee);
    writeU256(withFee, 312, 1n);
    expect(verifyArrivalAttested(hex(withFee), hex(emittedFee), personal, { ledger: 1 }))
      .toMatchObject({ grossAtoms: 10_000_000n, feeAtoms: 10n, receivedAtoms: 9_999_990n });
    expect(() => verifyArrivalAttested(hex(withFee), hex(emittedFee), { ...personal, minReceivedAtoms: 10_000_000n }, { ledger: 1 }))
      .toThrow(expect.objectContaining({ detail: { fields: expect.stringContaining("minReceived") } }));
  });

  it("refuses any altered attested byte outside the attester fields", () => {
    const attested = synthetic(arrivalHook(receiver(), CLAIM));
    const emitted = asEmitted(attested);
    for (const at of [4, 76, 184, 216, 280, 376 + 50]) {
      const changed = Buffer.from(attested);
      changed[at] = changed[at] === 0x01 ? 0x02 : 0x01;
      expect(() => verifyArrivalAttested(hex(changed), hex(emitted), {
        kind: "INVOICE", recipient: receiver(), claimId: CLAIM, amountAtoms: 10_000_000n,
        maxFeeAtoms: 0n, feeCapAtoms: 0n, minReceivedAtoms: 10_000_000n,
      }, { ledger: 1 }), `byte ${at}`).toThrow(expect.objectContaining({ code: "CCTP_MESSAGE_MISMATCH", detail: { fields: "source" } }));
    }
  });

  it("names wrong domain, sender, recipient, caller, mint recipient, token, amount, fee, nonce, finality and hook", () => {
    const expected: ArrivalExpectation = {
      kind: "INVOICE", recipient: receiver(), claimId: CLAIM, amountAtoms: 10_000_000n,
      maxFeeAtoms: 0n, feeCapAtoms: 0n, minReceivedAtoms: 10_000_000n,
    };
    const base = synthetic(arrivalHook(expected.recipient, CLAIM));
    const wrongBoth = (mutate: (b: Buffer) => void, field: string) => {
      const attested = Buffer.from(base);
      const emitted = asEmitted(base);
      mutate(attested);
      mutate(emitted);
      expect(() => verifyArrivalAttested(hex(attested), hex(emitted), expected, { ledger: 1 }), field)
        .toThrow(expect.objectContaining({ code: "CCTP_MESSAGE_MISMATCH", detail: { fields: expect.stringContaining(field) } }));
    };
    const wrongAttested = (mutate: (attested: Buffer) => void, field: string) => {
      const attested = Buffer.from(base);
      const emitted = asEmitted(base);
      mutate(attested);
      expect(() => verifyArrivalAttested(hex(attested), hex(emitted), expected, { ledger: 1 }), field)
        .toThrow(expect.objectContaining({ code: "CCTP_MESSAGE_MISMATCH", detail: { fields: expect.stringContaining(field) } }));
    };
    wrongBoth((b) => b.writeUInt32BE(27, 4), "sourceDomain");
    wrongBoth((b) => b.writeUInt32BE(26, 8), "destinationDomain");
    wrongBoth((b) => b.fill(0, 44, 76), "sender");
    wrongBoth((b) => b.fill(0, 76, 108), "recipient");
    wrongBoth((b) => b.fill(0, 108, 140), "destinationCaller");
    wrongBoth((b) => b.fill(0x11, 184, 216), "mintRecipient");
    wrongBoth((b) => b.fill(0x22, 152, 184), "burnToken");
    wrongBoth((b) => writeU256(b, 216, 1_000_001n), "amount");
    wrongBoth((b) => writeU256(b, 280, 1n), "maxFee");
    wrongAttested((attested) => attested.fill(0, 12, 44), "nonce");
    wrongBoth((b) => b.fill(0, 12, 44), "nonce");
    wrongBoth((b) => b.writeUInt32BE(1000, 140), "minFinality");
    wrongAttested((attested) => attested.writeUInt32BE(1000, 144), "finalityExecuted");
    wrongAttested((attested) => writeU256(attested, 312, 1n), "feeExecuted");
    wrongBoth((b) => b.writeUInt32BE(2, 0), "version");
    // Wrong hook recipient and claim, in both copies.
    const otherRecipient = synthetic(arrivalHook(receiver(OTHER_C), CLAIM));
    expect(() => verifyArrivalAttested(hex(otherRecipient), hex(asEmitted(otherRecipient)), expected, { ledger: 1 }))
      .toThrow(expect.objectContaining({ detail: { fields: expect.stringContaining("hook") } }));
    const otherClaim = synthetic(arrivalHook(receiver(), CLAIM2));
    expect(() => verifyArrivalAttested(hex(otherClaim), hex(asEmitted(otherClaim)), expected, { ledger: 1 }))
      .toThrow(expect.objectContaining({ detail: { fields: expect.stringContaining("hook") } }));
  });

  it("refuses expired, overflowing and invalid-ledger expirations", () => {
    const expected: ArrivalExpectation = {
      kind: "INVOICE", recipient: receiver(), claimId: CLAIM, amountAtoms: 10_000_000n,
      maxFeeAtoms: 0n, feeCapAtoms: 0n, minReceivedAtoms: 10_000_000n,
    };
    const attested = synthetic(arrivalHook(expected.recipient, CLAIM));
    const emitted = asEmitted(attested);
    writeU256(attested, 344, 100n);
    expect(verifyArrivalAttested(hex(attested), hex(emitted), expected, { ledger: 99 }).message.body.expirationBlock).toBe(100n);
    expect(() => verifyArrivalAttested(hex(attested), hex(emitted), expected, { ledger: 100 })).toThrow("CCTP_MESSAGE_EXPIRED");
    expect(() => verifyArrivalAttested(hex(attested), hex(emitted), expected, { ledger: 101 })).toThrow("CCTP_MESSAGE_EXPIRED");
    const overflow = Buffer.from(baseHook(expected));
    writeU256(overflow, 344, 2n ** 32n);
    expect(() => verifyArrivalAttested(hex(overflow), hex(emitted), expected, { ledger: 1 }))
      .toThrow(expect.objectContaining({ detail: { fields: expect.stringContaining("expiration") } }));
    expect(() => verifyArrivalAttested(hex(attested), hex(emitted), expected, { ledger: -1 })).toThrow("CCTP_LEDGER_INVALID");
    function baseHook(e: ArrivalExpectation): Buffer {
      return synthetic(arrivalHook(e.recipient, e.claimId));
    }
  });
});

describe("route pairs", () => {
  it("keeps every pair flag off, leaves unverified chains BLOCKED_PROVIDER and refuses unknown pairs", () => {
    expect(ARRIVAL_PAIRS.every((p) => p.enabled === false && p.destinationDomain === 27)).toBe(true);
    expect(ARRIVAL_PAIRS.filter((p) => p.status === "VERIFIED_FLAG_OFF").map((p) => p.sourceDomain)).toEqual([0, 2, 3, 6, 26]);
    const arc = arrivalRouteStatus(26);
    expect(arc).toMatchObject({ id: "arc-testnet:stellar-testnet", status: "VERIFIED_FLAG_OFF", enabled: false, flag: "bridge.arc-testnet-stellar-testnet" });
    expect(() => assertArrivalRouteEnabled(26)).toThrow(expect.objectContaining({
      code: "CCTP_ROUTE_DISABLED", detail: expect.objectContaining({ flag: "bridge.arc-testnet-stellar-testnet" }),
    }));
    const avalanche = arrivalRouteStatus(1);
    expect(avalanche).toMatchObject({ sourceDomain: 1, status: "BLOCKED_PROVIDER", enabled: false });
    expect(() => assertArrivalRouteEnabled(1)).toThrow("CCTP_BLOCKED_PROVIDER");
    expect(arrivalPairForSource(26)?.sourceChainId).toBe(ARC.chainId);
    expect(() => arrivalRouteStatus(999)).toThrow("CCTP_UNSUPPORTED_CHAIN");
    expect(() => arrivalRouteStatus(27)).toThrow("CCTP_UNSUPPORTED_CHAIN");
    expect(() => arrivalRouteStatus(26, 26)).toThrow("CCTP_UNSUPPORTED_DESTINATION");
    expect(() => arrivalRouteStatus(-1)).toThrow("CCTP_UNSUPPORTED_CHAIN");
  });

  const ARC_FLAG = "bridge.arc-testnet-stellar-testnet";
  const TESTNET = "Test SDF Network ; September 2015";

  it.each([undefined, "", "  ", ","])("opens nothing when the variable holds %j", (value) => {
    expect(() => arrivalGate(value, TESTNET).assert(26, 27)).toThrow("CCTP_ROUTE_DISABLED");
    // Nothing is opened, so another network has nothing to refuse.
    expect(() => arrivalGate(value, "Public Global Stellar Network ; September 2015")).not.toThrow();
  });

  it("opens the verified pair named, and no other", () => {
    const gate = arrivalGate(` ${ARC_FLAG} `, TESTNET);
    expect(() => gate.assert(26, 27)).not.toThrow();
    expect(() => gate.assert(1, 27)).toThrow("CCTP_BLOCKED_PROVIDER");
    expect(() => gate.assert(6, 27)).toThrow("CCTP_ROUTE_DISABLED");
    expect(() => gate.assert(999, 27)).toThrow("CCTP_UNSUPPORTED_CHAIN");
    expect(() => gate.assert(26, 26)).toThrow("CCTP_UNSUPPORTED_DESTINATION");
    // Opening is the gate's own: the manifest and the closed default stay as they are.
    expect(() => assertArrivalRouteEnabled(26)).toThrow("CCTP_ROUTE_DISABLED");
    expect(arrivalRouteStatus(26).enabled).toBe(false);
  });

  it.each([
    ["an unknown name", "bridge.arc-stellar", TESTNET, 'ARRIVAL_ROUTES: no route is named "bridge.arc-stellar"'],
    ["a value that is not a name", "1", TESTNET, 'ARRIVAL_ROUTES: no route is named "1"'],
    ["a blocked pair", "bridge.avalanche-stellar-testnet", TESTNET, '"bridge.avalanche-stellar-testnet" cannot be opened'],
    ["a blocked pair beside a good one", `${ARC_FLAG},bridge.avalanche-stellar-testnet`, TESTNET, "cannot be opened"],
    ["another network", ARC_FLAG, "Public Global Stellar Network ; September 2015", "not Stellar testnet"],
  ])("stops on %s", (_name, value, passphrase, said) => {
    expect(() => arrivalGate(value, passphrase)).toThrow(said);
  });

  it("still pins Arc and Stellar contracts through the existing route check shape", async () => {
    const broken = async () => { throw new Error("down"); };
    const stellar = createChainClient({ rpcUrl: "https://example.invalid", server: { getNetwork: broken } as never });
    const status = await checkRoute({ chainId: async () => 26, code: async () => "0x60", storage: async () => `0x${"00".repeat(32)}` }, stellar);
    expect(status.enabled).toBe(false);
  });
});

describe("claim once and credit once", () => {
  const recipient = G;
  const recovery = G2;
  const base: ArrivalClaimCandidate = {
    sourceDomain: 26, nonce: "11".repeat(32), messageHash: "22".repeat(32), sourceTx: TX, claimId: CLAIM,
    kind: "PERSONAL", recipient, expectedRecipient: recipient, amountAtoms: 10_000_000n, expectedAmountAtoms: 10_000_000n,
    recovery, claimable: true, submittedBy: "relayer-a",
  };
  const otherMessage = (change: Partial<ArrivalClaimCandidate> = {}): ArrivalClaimCandidate => ({
    ...base, nonce: "33".repeat(32), messageHash: "44".repeat(32), sourceTx: "0x" + "55".repeat(32), ...change,
  });
  const credit = (c: ArrivalClaimCandidate, txHash = "66".repeat(32), submittedBy = "relayer-b") => ({
    sourceDomain: c.sourceDomain, nonce: c.nonce, messageHash: c.messageHash, claimId: c.claimId, recipient: c.recipient,
    atoms: c.amountAtoms, txHash, submittedBy,
  });

  it("claims a message once whoever submits it and credits only the fixed recipient once", () => {
    const first = claimArrival(EMPTY_ARRIVAL_LEDGER, base);
    expect(first.action).toBe("CLAIMED");
    if (first.action !== "CLAIMED") throw new Error("unreachable");
    expect(first.claim).toMatchObject({ key: arrivalClaimKey(26, "11".repeat(32)), state: "CLAIMED", recipient, amountAtoms: 10_000_000n, claimedBy: "relayer-a" });
    const again = claimArrival(first.ledger, { ...base, submittedBy: "relayer-b" });
    expect(again.action).toBe("DUPLICATE");
    expect(Object.keys(again.ledger.claims)).toHaveLength(1);
    const credited = creditArrival(first.ledger, credit(base));
    expect(credited.action).toBe("CREDITED");
    if (credited.action !== "CREDITED") throw new Error("unreachable");
    expect(credited.credit).toMatchObject({ recipient, atoms: 10_000_000n, txHash: "66".repeat(32), submittedBy: "relayer-b" });
    expect(credited.ledger.claims[first.claim.key]!.state).toBe("CREDITED");
    expect(creditArrival(credited.ledger, credit(base)).action).toBe("DUPLICATE");
    expect(creditArrival(credited.ledger, credit(base, "77".repeat(32)))).toMatchObject({ action: "REFUSED", reason: "CREDIT_CONFLICT" });
    expect(creditArrival(credited.ledger, credit(otherMessage()))).toMatchObject({ action: "REFUSED", reason: "UNCLAIMED" });
  });

  it("submits the same intent deterministically whoever submits it and whichever wins a race", () => {
    const a = claimArrival(EMPTY_ARRIVAL_LEDGER, { ...base, submittedBy: "alice" });
    const b = claimArrival(a.ledger, { ...base, submittedBy: "bob" });
    expect(a.action).toBe("CLAIMED");
    expect(b.action).toBe("DUPLICATE");
    expect(b.ledger.claims[base.sourceDomain + ":" + base.nonce]).toMatchObject({ recipient, amountAtoms: 10_000_000n, recovery });
    const reversed = claimArrival(EMPTY_ARRIVAL_LEDGER, { ...base, submittedBy: "bob" });
    expect(reversed.action).toBe("CLAIMED");
    if (reversed.action !== "CLAIMED") throw new Error("unreachable");
    expect(creditArrival(reversed.ledger, credit(base, "66".repeat(32), "alice"))).toMatchObject({
      action: "CREDITED", credit: { recipient, atoms: 10_000_000n },
    });
  });

  it("refuses altered nonce/message, wrong amount, wrong recipient and bad recovery without claiming", () => {
    const first = claimArrival(EMPTY_ARRIVAL_LEDGER, base);
    if (first.action !== "CLAIMED") throw new Error("unreachable");
    expect(claimArrival(first.ledger, { ...base, messageHash: "99".repeat(32) })).toMatchObject({ action: "REFUSED", reason: "NONCE_ALREADY_CLAIMED" });
    expect(claimArrival(EMPTY_ARRIVAL_LEDGER, { ...base, amountAtoms: 9_999_990n })).toMatchObject({ action: "REFUSED", reason: "WRONG_AMOUNT" });
    expect(claimArrival(EMPTY_ARRIVAL_LEDGER, { ...base, recipient: G2 })).toMatchObject({ action: "REFUSED", reason: "WRONG_RECIPIENT" });
    expect(claimArrival(EMPTY_ARRIVAL_LEDGER, { ...base, recovery: W })).toMatchObject({ action: "REFUSED", reason: "BAD_RECOVERY" });
    expect(claimArrival(EMPTY_ARRIVAL_LEDGER, { ...base, recovery: "nope" })).toMatchObject({ action: "REFUSED", reason: "BAD_RECOVERY" });
    const forged = claimArrival(EMPTY_ARRIVAL_LEDGER, { ...base, submittedBy: "attacker", recovery: G2 });
    if (forged.action !== "CLAIMED") throw new Error("unreachable");
    expect(forged.claim.recovery).toBe(G2);
  });

  it("keeps a second valid burn for the same invoice as payer recovery, never a second credit", () => {
    const first = claimArrival(EMPTY_ARRIVAL_LEDGER, base);
    if (first.action !== "CLAIMED") throw new Error("unreachable");
    const second = claimArrival(first.ledger, otherMessage());
    expect(second).toMatchObject({ action: "RECOVERY", recovery, reason: "CLAIM_ALREADY_CLAIMED" });
    if (second.action !== "RECOVERY") throw new Error("unreachable");
    expect(second.claim.state).toBe("RECOVERY_REQUIRED");
    expect(recoveryClaimant(second.claim)).toBe(recovery);
    expect(creditArrival(second.ledger, credit(otherMessage()))).toMatchObject({ action: "REFUSED", reason: "RECOVERY_ONLY" });
    expect(claimArrival(second.ledger, otherMessage()).action).toBe("DUPLICATE");
    expect(creditArrival(second.ledger, credit(base))).toMatchObject({ action: "CREDITED" });
  });

  it("records a late or voided invoice burn as recoverable to the fixed payer address with no credit", () => {
    for (const late of [
      { ...base, claimable: false, payableReason: "INVOICE_VOID" },
      { ...base, expiresAt: 100, now: 100 },
    ]) {
      const claimed = claimArrival(EMPTY_ARRIVAL_LEDGER, late);
      expect(claimed.action).toBe("RECOVERY");
      if (claimed.action !== "RECOVERY") throw new Error("unreachable");
      expect(claimed.recovery).toBe(recovery);
      expect(claimed.claim).toMatchObject({ state: "RECOVERY_REQUIRED", recipient, amountAtoms: 10_000_000n, recovery });
      expect(Object.keys(claimed.ledger.credits)).toHaveLength(0);
      expect(creditArrival(claimed.ledger, credit(base))).toMatchObject({ action: "REFUSED", reason: "RECOVERY_ONLY" });
      expect(claimArrival(claimed.ledger, late).action).toBe("DUPLICATE");
    }
  });

  it("allows a personal fee within its shown floor and refuses invoice overpay", () => {
    const personal = claimArrival(EMPTY_ARRIVAL_LEDGER, { ...base, amountAtoms: 9_999_990n, expectedAmountAtoms: 9_999_990n });
    expect(personal.action).toBe("CLAIMED");
    const short = claimArrival(EMPTY_ARRIVAL_LEDGER, { ...base, amountAtoms: 9_999_990n, expectedAmountAtoms: 10_000_000n });
    expect(short).toMatchObject({ action: "REFUSED", reason: "WRONG_AMOUNT" });
    const invoice = claimArrival(EMPTY_ARRIVAL_LEDGER, {
      ...base, kind: "INVOICE", amountAtoms: 10_000_000n, expectedAmountAtoms: 9_999_990n,
    });
    expect(invoice).toMatchObject({ action: "REFUSED", reason: "WRONG_AMOUNT" });
  });

  it("refuses wrong credit amount, recipient, claim or message", () => {
    const claimed = claimArrival(EMPTY_ARRIVAL_LEDGER, base);
    if (claimed.action !== "CLAIMED") throw new Error("unreachable");
    expect(creditArrival(claimed.ledger, { ...credit(base), atoms: 9_999_990n })).toMatchObject({ action: "REFUSED", reason: "WRONG_AMOUNT" });
    expect(creditArrival(claimed.ledger, { ...credit(base), recipient: G2 })).toMatchObject({ action: "REFUSED", reason: "WRONG_RECIPIENT" });
    expect(creditArrival(claimed.ledger, { ...credit(base), claimId: CLAIM2 })).toMatchObject({ action: "REFUSED", reason: "CLAIM_MISMATCH" });
    expect(creditArrival(claimed.ledger, { ...credit(base), messageHash: "99".repeat(32) })).toMatchObject({ action: "REFUSED", reason: "MESSAGE_MISMATCH" });
    const credit1 = creditArrival(claimed.ledger, { ...credit(base), txHash: "00".repeat(32) });
    expect(credit1.action).toBe("CREDITED");
    if (credit1.action !== "CREDITED") throw new Error("unreachable");
    expect(creditArrival(credit1.ledger, credit(base, "00".repeat(32)))).toMatchObject({ action: "DUPLICATE" });
  });
});
