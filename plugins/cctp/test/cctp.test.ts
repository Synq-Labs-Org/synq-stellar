/** LOCAL_UNIT. Vectors: the preflight hook vector and values recorded from testnet (fixtures/). */
import { StrKey } from "@stellar/stellar-sdk";
import { cctpToStellar, parseDecimal, stellarToCctp, USDC_CCTP_DECIMALS, USDC_STELLAR_DECIMALS } from "@sync-stellar/domain";
import { createChainClient } from "@sync-stellar/chain-stellar";
import fc from "fast-check";
import { encodeFunctionData, toFunctionSelector } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";
import {
  ARC, buildApproveCall, buildBurnCall, checkRoute, contractBytes32, createIrisClient, decodeBurnCalldata, decodeForwarderHook,
  decodeMessage, encodeBurnCalldata, erc20Abi, forwarderHook, messageHash, mintAndForwardCall, preflightApprove, preflightBurn,
  preflightSignedBurn, sentMessages, STELLAR, verifyAttested, waitForAttestation, type BurnExpectation, type BurnFields, type EvmCall, type Hex, type SourceReceipt,
} from "../src/index.ts";
import recorded from "./fixtures/recorded-testnet.json" with { type: "json" };

const C = "CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE";
const W = "WCEWWBSY2Y2EJMKJR25HRXIX7JVNVA77TB66F56F5MILGYUJZFPRYAAAAAAAAAAAFLDG6";
const VECTOR = "0x" + "00".repeat(24) + "00000000" + "00000038"
  + "43413344354b52594d364342374f5751365457595252335a345437474e5a4c4b4552594e5a47474135534f414f5049465936595147415845";
const INTENT = "ab".repeat(32);
const expected: BurnExpectation = { amount: 1_000_000n, receiver: C, intentId: INTENT, maxFee: 0n, feeCap: 0n };
const fields = (): BurnFields => decodeBurnCalldata(buildBurnCall(expected).data);
const flip = (hex: Hex, at: number): Hex => `0x${hex.slice(2, at)}${hex[at] === "1" ? "2" : "1"}${hex.slice(at + 1)}`;

describe("hook layout", () => {
  it("P05-T03 matches the verified byte vector", () => {
    expect(forwarderHook(C)).toBe(VECTOR);
    expect((forwarderHook(C).length - 2) / 2).toBe(88);
    expect(forwarderHook(C, INTENT)).toBe(VECTOR + INTENT);
    expect(decodeForwarderHook(forwarderHook(C, INTENT))).toEqual({ recipient: C, trailer: INTENT });
  });

  it("P05-T03 refuses muxed contract, account and muxed account recipients", () => {
    expect(() => forwarderHook(W)).toThrow("CCTP_RECIPIENT_MUXED_CONTRACT");
    for (const bad of ["GB5R7SUDSGDIT65CKYECCE4RZFOHW2H55K534GVGBX6KPQAHSQJB4BHM", "MB5R7SUDSGDIT65CKYECCE4RZFOHW2H55K534GVGBX6KPQAHSQJB4AAAAAAAABTZGL7XI", "CA3D5", ""]) {
      expect(() => forwarderHook(bad)).toThrow("CCTP_RECIPIENT_NOT_CONTRACT");
    }
    expect(() => buildBurnCall({ ...expected, receiver: W })).toThrow("CCTP_RECIPIENT_MUXED_CONTRACT");
  });
});

describe("burn calldata", () => {
  it("P05-T03 re-encodes the recorded testnet burn byte for byte", () => {
    const got = decodeBurnCalldata(recorded.burn.input);
    expect(got).toMatchObject({ amount: 1_000_000n, destinationDomain: 27, maxFee: 0n, minFinalityThreshold: 2000,
      mintRecipient: contractBytes32(STELLAR.forwarder), destinationCaller: contractBytes32(STELLAR.forwarder) });
    expect(encodeBurnCalldata(got)).toBe(recorded.burn.input);
    expect(recorded.burn.input.startsWith(toFunctionSelector("depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)"))).toBe(true);
  });

  it("P05-T03 accepts exactly the intended call", () => {
    expect(preflightBurn(buildBurnCall(expected), expected).hookData).toBe(forwarderHook(C, INTENT));
    preflightApprove(buildApproveCall(expected), expected);
  });

  const other = StrKey.encodeContract(Buffer.alloc(32, 7));
  const tampered: [string, Partial<BurnFields>][] = [
    ["amount", { amount: 1_000_001n }],
    ["domain", { destinationDomain: 26 }],
    ["recipient", { mintRecipient: contractBytes32(C) }],
    ["token", { burnToken: ARC.tokenMessenger }],
    ["caller", { destinationCaller: `0x${"00".repeat(32)}` }],
    ["feeCap", { maxFee: 1n }],
    ["finality", { minFinalityThreshold: 1000 }],
    ["hook", { hookData: forwarderHook(other, INTENT) }],
    ["hook", { hookData: forwarderHook(C, "cd".repeat(32)) }],
    ["hook", { hookData: forwarderHook(C) }],
    ["hook", { hookData: `0x636374702d666f7277617264${"00".repeat(20)}` }],
  ];
  it.each(tampered)("P05-T03 refuses a tampered %s", (field, change) => {
    const call = { ...buildBurnCall(expected), data: encodeBurnCalldata({ ...fields(), ...change }) };
    expect(() => preflightBurn(call, expected)).toThrow(expect.objectContaining({ code: "CCTP_PREFLIGHT", detail: { fields: field } }));
  });

  it.each<[string, Partial<EvmCall>]>([
    ["chain", { chainId: 1 }], ["contract", { to: ARC.messageTransmitter }], ["value", { value: 1n }],
  ])("P05-T03 refuses a tampered transaction %s", (field, change) => {
    expect(() => preflightBurn({ ...buildBurnCall(expected), ...change }, expected)).toThrow(expect.objectContaining({ detail: { fields: field } }));
  });

  it("P05-T03 refuses every single-nibble change and any appended or missing bytes", () => {
    const call = buildBurnCall(expected);
    for (let at = 2; at < call.data.length; at++) {
      expect(() => preflightBurn({ ...call, data: flip(call.data, at) }, expected), `nibble ${at}`).toThrow("CCTP_PREFLIGHT");
    }
    for (const data of [`${call.data}00`, `${call.data}${"00".repeat(32)}`, call.data.slice(0, -2), "0x"]) {
      expect(() => preflightBurn({ ...call, data: data as Hex }, expected)).toThrow("CCTP_PREFLIGHT");
    }
  });

  it("P05-T03 checks the signed bytes and signer before broadcast", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const sign = (call: EvmCall) => account.signTransaction({ ...call, type: "eip1559", nonce: 0, gas: 200_000n, maxFeePerGas: 25_000_000_000n, maxPriorityFeePerGas: 1n });
    await preflightSignedBurn(await sign(buildBurnCall(expected)), { ...expected, sender: account.address });
    await expect(preflightSignedBurn(await sign(buildBurnCall({ ...expected, amount: 2_000_000n })), expected)).rejects.toThrow("CCTP_PREFLIGHT");
    await expect(preflightSignedBurn(await sign(buildBurnCall(expected)), { ...expected, sender: ARC.usdc })).rejects.toThrow("CCTP_PREFLIGHT");
  });

  it("P05-T03 refuses a fee above the cap or not below the amount, and a wrong approval", () => {
    expect(() => buildBurnCall({ ...expected, maxFee: 2n, feeCap: 1n })).toThrow("CCTP_FEE_OVER_CAP");
    expect(() => buildBurnCall({ ...expected, maxFee: 1_000_000n, feeCap: 2_000_000n })).toThrow("CCTP_FEE_OVER_CAP");
    const unlimited = { ...buildApproveCall(expected), data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [ARC.tokenMessenger, 2n ** 256n - 1n] }) };
    expect(() => preflightApprove(unlimited, expected)).toThrow("CCTP_PREFLIGHT");
  });
});

describe("decimals", () => {
  it("P05-T04 1 USDC is 1e6 source units and 1e7 Stellar units", () => {
    expect(parseDecimal("1", USDC_CCTP_DECIMALS)).toBe(1_000_000n);
    expect(parseDecimal("1", USDC_STELLAR_DECIMALS)).toBe(10_000_000n);
    expect(cctpToStellar(1_000_000n)).toBe(10_000_000n);
    expect(stellarToCctp(10_000_000n)).toBe(1_000_000n);
    // The recorded testnet transfer: burned 1000000, forwarder moved 10000000.
    const minted = decodeMessage(recorded.iris.body.messages[0]!.message).body.amount;
    expect(recorded.mint.events.at(-1)!.d).toMatchObject({ amount: String(cctpToStellar(minted)) });
  });

  it("P05-T04 refuses dust, excess precision, negatives and overflow", () => {
    expect(() => stellarToCctp(10_000_001n)).toThrow("AMOUNT_HAS_CCTP_DUST");
    expect(() => stellarToCctp(1n)).toThrow("AMOUNT_HAS_CCTP_DUST");
    expect(() => parseDecimal("1.0000001", USDC_CCTP_DECIMALS)).toThrow("AMOUNT_PRECISION_UNSUPPORTED");
    expect(() => cctpToStellar(-1n)).toThrow("AMOUNT_OUT_OF_RANGE");
    expect(() => cctpToStellar(2n ** 127n - 1n)).toThrow("AMOUNT_OUT_OF_RANGE");
    fc.assert(fc.property(fc.bigInt({ min: 0n, max: 10n ** 30n }), (a) => stellarToCctp(cctpToStellar(a)) === a));
  });
});

describe("attested message", () => {
  const source = sentMessages(recorded.burn as SourceReceipt);
  const attested = recorded.iris.body.messages[0]!.message as Hex;
  // The recorded burn paid a G account with no trailer, so the intent checks use what it actually carried.
  const real = decodeMessage(attested);

  it("P05-T03 the attested message differs from the source only in attester fields", () => {
    expect(source).toHaveLength(1);
    expect(decodeMessage(source[0]!).nonce).toBe("0".repeat(64));
    expect(real).toMatchObject({ sourceDomain: 26, destinationDomain: 27, finalityThresholdExecuted: 2000 });
    expect(real.nonce).toBe(recorded.iris.body.messages[0]!.eventNonce.slice(2));
    expect(messageHash(attested)).toMatch(/^[0-9a-f]{64}$/);
    // Same message, but the hook names a G account: the only refused field is the hook.
    expect(() => verifyAttested(attested, source[0]!, { amount: 1_000_000n, receiver: C, intentId: INTENT, maxFee: 0n }))
      .toThrow(expect.objectContaining({ detail: { fields: "hook" } }));
  });

  it("P05-T03 refuses an attested message altered anywhere the source transaction fixes", () => {
    const e = { amount: 1_000_000n, receiver: C, intentId: INTENT, maxFee: 0n };
    for (const at of [2 + 2 * 4 + 7, 2 + 2 * 44 + 30, 2 + 2 * (148 + 68) + 63, attested.length - 1]) {
      expect(() => verifyAttested(flip(attested, at), source[0]!, e)).toThrow(expect.objectContaining({ detail: { fields: "source" } }));
    }
  });

  it("ignores MessageSent from any other contract", () => {
    const logs = recorded.burn.logs.map((l) => ({ ...l, address: ARC.tokenMessenger }));
    expect(sentMessages({ status: "success", logs })).toEqual([]);
  });

  it("builds mint_and_forward with the two byte arguments", () => {
    const call = mintAndForwardCall(attested, recorded.iris.body.messages[0]!.attestation);
    expect(call).toMatchObject({ contract: STELLAR.forwarder, fn: "mint_and_forward" });
    expect(call.args.map((a) => a.type)).toEqual(["scvBytes", "scvBytes"]);
  });
});

describe("attestation client", () => {
  const tx = recorded.burn.hash;
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  it("backs off from 404 to complete with growing, capped delays", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(reply(404, {})).mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(reply(200, { messages: [{ message: "0x", status: "pending_confirmations", attestation: "PENDING" }] }))
      .mockResolvedValueOnce(reply(200, recorded.iris.body));
    const delays: number[] = [];
    const messages = await waitForAttestation(createIrisClient({ fetch }), 26, tx, { attempts: 5, firstMs: 10, maxMs: 25, sleep: async (ms) => { delays.push(ms); } });
    expect(messages).toHaveLength(1);
    expect(delays).toEqual([10, 20, 25]);
  });

  it("keeps waiting on the answer Iris really gives before a message is attested", async () => {
    // As recorded from the sandbox on 2026-12-23 (evidence/P15/raw/upstream/attestation-outage.json).
    const notReady = { messages: [{ message: null, eventNonce: "", attestation: "PENDING", status: "pending_confirmations" }] };
    const poll = (body: unknown) => createIrisClient({ fetch: async () => reply(200, body) }).poll(26, tx);
    expect(await poll(notReady)).toEqual({ status: "pending" });
    // Nothing without a real message is ever complete.
    expect(await poll({ messages: [{ ...notReady.messages[0], status: "complete" }] })).toEqual({ status: "pending" });
    await expect(poll({ messages: [{ attestation: "PENDING", status: "pending_confirmations" }] })).rejects.toThrow("CCTP_ATTESTATION_MALFORMED");
  });

  it("stops after the last attempt and at once on 429 or a malformed answer", async () => {
    const wait = (response: () => Response, attempts = 3) => {
      const fetch = vi.fn(async () => response());
      return { fetch, done: waitForAttestation(createIrisClient({ fetch }), 26, tx, { attempts, firstMs: 1, maxMs: 1, sleep: async () => {} }) };
    };
    const timeout = wait(() => reply(404, {}));
    await expect(timeout.done).rejects.toThrow("CCTP_ATTESTATION_TIMEOUT");
    expect(timeout.fetch).toHaveBeenCalledTimes(3);
    const limited = wait(() => reply(429, {}));
    await expect(limited.done).rejects.toThrow("CCTP_ATTESTATION_RATE_LIMITED");
    expect(limited.fetch).toHaveBeenCalledTimes(1);
    await expect(wait(() => reply(200, { nope: true })).done).rejects.toThrow("CCTP_ATTESTATION_MALFORMED");
    expect(() => createIrisClient({ host: "https://iris-api.circle.com" })).toThrow("CCTP_NOT_SANDBOX");
  });

  it("refuses redirects, oversized bodies, slow streams, bad domains and malformed shapes", async () => {
    let seenInit: RequestInit | undefined;
    let seenUrl = "";
    const client = createIrisClient({
      fetch: async (url, init) => {
        seenUrl = String(url);
        seenInit = init;
        return reply(200, recorded.iris.body);
      },
    });
    expect(await client.poll(26, tx)).toMatchObject({ status: "complete" });
    expect(seenUrl).toBe(`https://iris-api-sandbox.circle.com/v2/messages/26?transactionHash=${tx}`);
    expect(seenInit?.redirect).toBe("error");

    await expect(createIrisClient({ fetch: async () => new Response("", { status: 302, headers: { location: "https://evil.invalid/" } }) }).poll(26, tx))
      .rejects.toThrow("CCTP_ATTESTATION_REDIRECT");
    const redirected = reply(200, recorded.iris.body);
    Object.defineProperty(redirected, "redirected", { value: true });
    await expect(createIrisClient({ fetch: async () => redirected }).poll(26, tx)).rejects.toThrow("CCTP_ATTESTATION_REDIRECT");
    const wrongOrigin = reply(200, recorded.iris.body);
    Object.defineProperty(wrongOrigin, "url", { value: "https://evil.invalid/v2/messages/26" });
    await expect(createIrisClient({ fetch: async () => wrongOrigin }).poll(26, tx)).rejects.toThrow("CCTP_ATTESTATION_REDIRECT");
    await expect(createIrisClient({ fetch: async () => { throw new TypeError("redirect"); } }).poll(26, tx)).resolves.toEqual({ status: "pending" });

    // Oversized stream with a lying small Content-Length header.
    const big = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64).fill(0x20));
        controller.enqueue(new Uint8Array(64).fill(0x20));
        controller.close();
      },
    });
    const oversized = new Response(big, { status: 200, headers: { "content-length": "10" } });
    await expect(createIrisClient({ maxBytes: 100, fetch: async () => oversized }).poll(26, tx))
      .rejects.toThrow("CCTP_ATTESTATION_TOO_LARGE");

    // Stream that stalls past timeoutMs leaves the deposit pending.
    const slow = new ReadableStream<Uint8Array>({ start() {} });
    expect(await createIrisClient({ timeoutMs: 20, fetch: async () => new Response(slow, { status: 200 }) }).poll(26, tx))
      .toEqual({ status: "pending" });

    await expect(client.poll(-1, tx)).rejects.toThrow("CCTP_BAD_DOMAIN");
    await expect(client.poll(1.5, tx)).rejects.toThrow("CCTP_BAD_DOMAIN");
    await expect(createIrisClient({ fetch: async () => reply(200, { ...recorded.iris.body, sourceTxHash: `0x${"1".repeat(64)}` }) }).poll(26, tx))
      .rejects.toThrow("CCTP_ATTESTATION_MALFORMED");
    await expect(createIrisClient({ fetch: async () => reply(200, { messages: [{ message: null, attestation: "PENDING", status: "unknown_status" }] }) }).poll(26, tx))
      .rejects.toThrow("CCTP_ATTESTATION_MALFORMED");
  });
});

describe("route pins", () => {
  it("disables the route when a read fails or a hash differs", async () => {
    const broken = async () => { throw new Error("down"); };
    const stellar = createChainClient({ rpcUrl: "https://example.invalid", server: { getNetwork: broken } as never });
    const status = await checkRoute({ chainId: async () => 1, code: async () => "0x60", storage: async () => `0x${"00".repeat(32)}` }, stellar);
    expect(status.enabled).toBe(false);
    expect(status.failures).toEqual(expect.arrayContaining(["chainId", "usdc", "tokenMessenger", "tokenMessenger.implementation", "forwarder:unreadable"]));
  });
});

it("asks Circle for a Stellar burn by its hash as Stellar writes it, without 0x", async () => {
  const asked: string[] = [];
  const get = (async (url: string) => { asked.push(new URL(url).searchParams.get("transactionHash")!); return Response.json({ messages: [{ status: "complete", message: "0xaa", attestation: "0xbb" }], sourceTxHash: asked.at(-1) }); }) as typeof fetch;
  const hash = "ab".repeat(32);
  expect((await createIrisClient({ fetch: get }).poll(27, `0x${hash}`)).status).toBe("complete");
  expect((await createIrisClient({ fetch: get }).poll(26, `0x${hash}`)).status).toBe("complete");
  expect(asked).toEqual([hash, `0x${hash}`]);
});
