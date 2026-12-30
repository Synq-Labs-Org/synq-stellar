/**
 * LOCAL_UNIT. What the browser reads before a passkey or a wallet signs anything between chains, held against the
 * server's own builders: the calls they make pass, and any one difference is refused. Nothing here is deployed or sent.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { xdr } from "../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js";
import type { AssetGroupDto, DepartureSigning, GroupArrival } from "@sync-stellar/schemas";
import { chainIntentId, registerIntentCall } from "../../api/src/arrivals/group.ts";
import {
  buildArrivalApproveCall, buildArrivalBurnCall, departureApproveCall, departureBurnCall, DEPOSIT_RECEIVER_CODE_HASH as SERVER_RECEIVER,
  verifiedReceiver, type DepartureCall,
} from "../../../plugins/cctp/src/index.ts";
import { setAssetPins } from "../src/lib/asset-groups-check.ts";
import { checksummed, addressProblem, sendableAtoms, signingProblems, termProblems, type Sending } from "../src/lib/departures.ts";
import { checkIntent, DEPOSIT_RECEIVER_CODE_HASH, type GroupChainTerms } from "../src/lib/groupChain.ts";
import { checkGroupBurn, STELLAR_USDC, type GroupBurnTerms } from "../src/lib/invoiceArrivals.ts";
import { TESTNET_NETWORK_ID, TESTNET_PASSPHRASE } from "../src/lib/network.ts";
import { TOKENS } from "../src/lib/pins.ts";
import { assetNodeEntries, instanceEntryXdr, MANDATE, MEMBER, NOW, OTHER_CONTRACT, PINS, payloadOf, SECONDS, VAULT, address } from "./asset-groups-fixtures.ts";

const RECIPIENT = "0x52908400098527886E0F7030069857D2E4169EE7";
const sending: Sending = { account: MEMBER, domain: 6, recipient: RECIPIENT, amountAtoms: "400000000", feeAtoms: "500000" };
const LEDGER = 1000;

const signingOf = (step: "APPROVE" | "BURN", call: DepartureCall): DepartureSigning => ({
  step, networkId: TESTNET_NETWORK_ID,
  invocation: { contract: call.contract, function: call.fn, args: call.args.map(({ name, type, value }) => ({ name, type, value })), subInvocations: [] },
} as unknown as DepartureSigning);
const terms = { account: MEMBER, domain: 6, recipient: RECIPIENT as `0x${string}`, amountAtoms: 400_000_000n, maxFeeAtoms: 500_000n };

describe("sending to another chain", () => {
  const approve = signingOf("APPROVE", departureApproveCall(terms, LEDGER + 2880));
  const burn = signingOf("BURN", departureBurnCall(terms));

  it("takes the server's two calls as they are", () => {
    expect(signingProblems(approve, "APPROVE", sending, LEDGER)).toEqual([]);
    expect(signingProblems(burn, "BURN", sending, null)).toEqual([]);
  });

  it.each([
    ["another amount", { amountAtoms: "400000010" }], ["another fee", { feeAtoms: "500010" }], ["another chain", { domain: 3 }],
    ["another address", { recipient: "0x8617E340B3D01FA5F11F306F4090FD50E238070D" }], ["another account", { account: OTHER_CONTRACT }],
  ])("refuses %s", (_, over) => {
    expect(signingProblems(burn, "BURN", { ...sending, ...over }, null)).not.toEqual([]);
  });

  it("refuses an approval that stands too long, or with no ledger to measure it by, and the wrong step", () => {
    expect(signingProblems(approve, "APPROVE", sending, LEDGER - 1000)).not.toEqual([]);
    expect(signingProblems(approve, "APPROVE", sending, null)).not.toEqual([]);
    expect(signingProblems(burn, "APPROVE", sending, LEDGER)).not.toEqual([]);
    expect(signingProblems({ ...burn, invocation: { ...burn.invocation, subInvocations: [burn.invocation as never] } }, "BURN", sending, null)).not.toEqual([]);
  });

  it("refuses terms that are not what was typed, or a fee above the cap", () => {
    const d = { domain: 6, chainId: 84532, recipient: RECIPIENT, amountAtoms: "400000000", feeAtoms: "500000", arrivesAtoms: "399500000" };
    const want = { domain: 6, recipient: RECIPIENT, amountAtoms: "400000000" };
    expect(termProblems(d as never, want)).toEqual([]);
    for (const over of [{ recipient: RECIPIENT.toLowerCase() }, { amountAtoms: "400000010" }, { feeAtoms: "20000010", arrivesAtoms: "379999990" }, { arrivesAtoms: "399999999" }, { chainId: 1 }]) {
      expect(termProblems({ ...d, ...over } as never, want)).not.toEqual([]);
    }
  });

  it("reads an address and an amount as the server does", () => {
    expect(checksummed(RECIPIENT.toLowerCase())).toBe(RECIPIENT);
    expect(addressProblem(RECIPIENT, 6)).toBeNull();
    expect(addressProblem("0x5290", 6)).toBe("SHAPE");
    expect(addressProblem(`0x${"0".repeat(40)}`, 6)).toBe("EMPTY");
    expect(addressProblem("0x036cbd53842c5426634e7929541ec2318f3dcf7e", 6)).toBe("CONTRACT");
    expect(addressProblem("0x8617E340B3D01FA5F11F306F4090FD50E238070d", 6)).toBe("CHECKSUM");
    expect(sendableAtoms("1.23456789")).toBeNull();
    expect(sendableAtoms("1.2345675")).toBe("12345670");
    expect(sendableAtoms("0.0000001")).toBeNull();
  });
});

describe("joining a group from another chain", () => {
  const RECEIVER = VAULT === OTHER_CONTRACT ? MANDATE : "CBELTNVMHMO5PDETHVPWW6RDULYRLVLNS54Y4OCOMN4TFYUECASDBTVH";
  const NONCE = "5a".repeat(32);
  const RULES = "33".repeat(32);
  const EXPIRES = SECONDS + 20 * 3600;
  const ID = chainIntentId(MEMBER, RECEIVER, Buffer.from(NONCE, "hex"));
  const group = {
    mode: "USDC_ONLY", assets: [{ asset: "USDC", contract: TOKENS.USDC }],
    contracts: [{ role: "vault", address: VAULT, wasmHash: PINS.vaultCode }, { role: "mandate", address: MANDATE, wasmHash: PINS.mandateCode }, { role: "authority", address: OTHER_CONTRACT, wasmHash: PINS.authorityCode }],
  } as unknown as AssetGroupDto;
  const want: GroupChainTerms = { groupId: "g", group, member: MEMBER, amountAtoms: 10_000_000n, minShares: 9_900_000n, rulesHash: RULES };
  const signed = { vault: VAULT, member: MEMBER, receiver: RECEIVER, intentId: ID, nonce: NONCE, maxAtoms: 10_000_000n, minAtoms: 10_000_000n, minShares: 9_900_000n, mandateHash: RULES, expiresAt: EXPIRES };

  function arrivalOf(over: Partial<typeof signed> = {}): GroupArrival {
    const call = registerIntentCall({ ...signed, ...over });
    // The server's values, read into this file's copy of the XDR classes.
    const args = call.args.map((a) => xdr.ScVal.fromXdr(a.val.toXdr("base64"), "base64"));
    const payload = payloadOf({ contract: call.contract, fn: call.fn, args, sub: [] });
    return {
      id: "ab".repeat(32), groupId: "g", receiver: RECEIVER, expiresAt: EXPIRES,
      operation: {
        kind: "REGISTER_INTENT", groupId: "g", networkId: TESTNET_NETWORK_ID, expiresAt: payload.expiresAt, rpId: "localhost", credentialId: "AQID",
        signingPayload: payload.challenge, consent: { signatureExpirationLedger: payload.expiresLedger },
        authorization: { networkPassphrase: TESTNET_PASSPHRASE, unsignedEntry: payload.unsignedEntry, contextRuleIds: payload.contextRuleIds },
      },
    } as unknown as GroupArrival;
  }

  function node(receiver: { code?: string; links?: Record<string, string> } = {}) {
    const links = receiver.links ?? { vault: VAULT, asset: STELLAR_USDC, member: MEMBER, recovery: MEMBER };
    const map = xdr.ScVal.scvMap(Object.keys(links).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: address(links[k]!) as never })));
    const own = { jsonrpc: "2.0", id: 1, result: { entries: [{ xdr: instanceEntryXdr(RECEIVER, receiver.code ?? DEPOSIT_RECEIVER_CODE_HASH, [["Config", map as never]]) }] } };
    let asked = 0;
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(asked++ === 0 ? assetNodeEntries() : own)));
  }
  const check = (arrival: GroupArrival, over: Partial<GroupChainTerms> = {}) => checkIntent(arrival, { ...want, ...over }, NOW, "localhost");

  afterEach(() => { vi.unstubAllGlobals(); setAssetPins(null); });

  it("signs the server's call for exactly what is shown, with the receiver the chain itself shows", async () => {
    setAssetPins(PINS);
    node();
    expect(DEPOSIT_RECEIVER_CODE_HASH).toBe(SERVER_RECEIVER);
    const checked = await check(arrivalOf());
    expect(checked).toMatchObject({ receiver: RECEIVER, claimId: ID, expiresAt: EXPIRES });
  });

  it.each([
    ["another amount", { maxAtoms: 10_000_010n }], ["another least amount", { minAtoms: 1_000_000n }], ["fewer shares", { minShares: 10_000n }],
    ["other rules", { mandateHash: "44".repeat(32) }], ["another member", { member: OTHER_CONTRACT }], ["another receiver", { receiver: OTHER_CONTRACT }],
    ["another time", { expiresAt: EXPIRES + 60 }], ["another vault", { vault: MANDATE }], ["another nonce", { nonce: "6b".repeat(32) }],
  ])("refuses a signature over %s", async (_, over) => {
    setAssetPins(PINS);
    node();
    await expect(check(arrivalOf(over))).rejects.toThrow();
  });

  it.each([
    ["other code", { code: "77".repeat(32) }],
    ["another way back", { links: { vault: VAULT, asset: STELLAR_USDC, member: MEMBER, recovery: OTHER_CONTRACT } }],
    ["another member", { links: { vault: VAULT, asset: STELLAR_USDC, member: OTHER_CONTRACT, recovery: MEMBER } }],
    ["another vault", { links: { vault: MANDATE, asset: STELLAR_USDC, member: MEMBER, recovery: MEMBER } }],
  ])("refuses a receiver with %s on the chain", async (_, receiver) => {
    setAssetPins(PINS);
    node(receiver);
    await expect(check(arrivalOf())).rejects.toThrow("receiving contract");
  });

  it("signs nothing while the chain cannot be asked", async () => {
    setAssetPins(PINS);
    vi.stubGlobal("fetch", async () => { throw new Error("offline"); });
    await expect(check(arrivalOf())).rejects.toThrow();
  });

  it("takes the two calls on the other chain only as signed", () => {
    const recipient = verifiedReceiver({ address: RECEIVER, kind: "GROUP", codeHash: SERVER_RECEIVER, pinnedCodeHash: SERVER_RECEIVER });
    const call = { kind: "GROUP" as const, sourceDomain: 6, recipient, claimId: ID, amountAtoms: 10_000_000n, maxFeeAtoms: 0n };
    const [approve, burn] = [buildArrivalApproveCall(call), buildArrivalBurnCall(call)];
    const calls = { id: "ab".repeat(32), chainId: burn.chainId, approve: { to: approve.to, data: approve.data }, burn: { to: burn.to, data: burn.data }, expiresAt: EXPIRES, lines: [] };
    const t: GroupBurnTerms = { id: calls.id, sourceDomain: 6, amountAtoms: "10000000", receiver: RECEIVER, claimId: ID, expiresAt: EXPIRES };
    expect(checkGroupBurn(calls, t, NOW)).toEqual([]);
    for (const over of [{ amountAtoms: "10000010" }, { receiver: OTHER_CONTRACT }, { claimId: "44".repeat(32) }, { sourceDomain: 3 }, { expiresAt: EXPIRES + 1 }, { id: "cd".repeat(32) }]) {
      expect(checkGroupBurn(calls, { ...t, ...over }, NOW)).not.toEqual([]);
    }
  });
});
