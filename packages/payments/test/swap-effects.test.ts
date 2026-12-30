/** A swap counts as done only for exactly the transfers approved, within the signed bounds and in time. */
import { describe, expect, it } from "vitest";
import { AQUARIUS_POOL, CONCENTRATED_RELEASE_HASH, TOKEN0, TOKEN1 } from "../../../plugins/aquarius/src/pins.ts";
import { USDC, XLM } from "../../registry/src/index.ts";
import {
  checkAuthorisation, describeSwap, effectsMatch, expectedTransfers, FEE_CEILINGS, type Observation, type PaymentIntent, type Transfer,
} from "../src/index.ts";
import { contractAt, FEE_TO, hex, intent } from "./fixtures.ts";

const MEMBER = contractAt("member");
const SWAP = contractAt("swap");
const rate = (num: string, den: string) => ({ num, den });

const swap = (over: Record<string, unknown> = {}): PaymentIntent => ({
  ...intent(), route: { id: "ASSET_SWAP", contract: SWAP },
  fee: { mode: "XLM", assetId: XLM.id, atoms: "300000", recipient: FEE_TO, quoteHash: hex("fee") },
  terms: {
    ...intent().terms, kind: "SWAP", payer: { kind: "CONTRACT_C", address: MEMBER }, recipient: { kind: "CONTRACT_C", address: MEMBER, bindingVersion: 0 },
    inputAssetId: XLM.id, outputAssetId: USDC.id, amountAtoms: "100000000", feeMode: "XLM",
    swap: {
      pool: AQUARIUS_POOL, codeHash: CONCENTRATED_RELEASE_HASH, quoteDigest: hex("quote"), quotedLedger: 1, quotedOutputAtoms: "11400000",
      minOutputAtoms: "11343000", maxOutputAtoms: "11600000", slippageBps: 50, createdAt: 1_999_999_900, expiry: 2_000_000_020,
      reflectorRate: rate("57", "500"), chainlinkRate: rate("57", "500"), lowerBound: rate("11", "100"), upperBound: rate("12", "100"),
    },
    ...over,
  } as never,
});

const move = (token: string, from: string, to: string, atoms: string): Transfer => ({ token, from, to, atoms });
const done = (out = "11400000"): Observation => ({
  transfers: [
    move(TOKEN1, MEMBER, SWAP, "100000000"), move(TOKEN1, MEMBER, FEE_TO, "300000"), move(TOKEN1, SWAP, AQUARIUS_POOL, "100000000"),
    move(TOKEN0, AQUARIUS_POOL, SWAP, out), move(TOKEN0, SWAP, MEMBER, out),
  ],
  returnedAtoms: out, closeTime: 2_000_000_000,
});
const edit = (index: number, change: Partial<Transfer>): Observation => ({ ...done(), transfers: done().transfers.map((t, i) => (i === index ? { ...t, ...change } : t)) });

describe("a finished swap", () => {
  it("is the one approved", () => {
    expect(effectsMatch(swap(), done())).toBe(true);
    expect(expectedTransfers(swap())).toEqual([move(TOKEN1, MEMBER, SWAP, "100000000"), move(TOKEN1, MEMBER, FEE_TO, "300000")]);
  });

  it.each([
    ["more spent", edit(0, { atoms: "100000001" })],
    ["another fee", edit(1, { atoms: "300001" })],
    ["a fee to someone else", edit(1, { to: contractAt("thief") })],
    ["a second transfer from the member", { ...done(), transfers: [...done().transfers, move(TOKEN0, MEMBER, contractAt("thief"), "1")] }],
    ["another pool", edit(2, { to: contractAt("other pool") })],
    ["the output to someone else", edit(4, { to: contractAt("thief") })],
    ["the output in the wrong token", edit(4, { token: TOKEN1 })],
    ["the output from somewhere else", edit(4, { from: contractAt("thief") })],
    ["a result that is not what was returned", { ...done(), returnedAtoms: "11400001" }],
    ["less than the minimum", done("11342999")],
    ["more than the maximum", done("11600001")],
    ["a ledger after the expiry", { ...done(), closeTime: 2_000_000_021 }],
    ["no close time", { transfers: done().transfers, returnedAtoms: "11400000" }],
  ] as [string, Observation][])("is not one with %s", (_name, observed) => {
    expect(effectsMatch(swap(), observed)).toBe(false);
  });

  it("is approved only as the pinned call: the same pool, the member as recipient and nothing added", () => {
    const port = { contract: SWAP, feeRecipient: FEE_TO, feeCeilings: FEE_CEILINGS };
    const good = describeSwap(SWAP, swap());
    expect(() => checkAuthorisation(swap(), good, port)).not.toThrow();
    for (const bad of [
      swap({ recipient: { kind: "CONTRACT_C", address: contractAt("thief"), bindingVersion: 0 } }),
      swap({ outputAssetId: XLM.id }),
      swap({ swap: { ...(swap().terms as never as { swap: object }).swap, pool: contractAt("other pool") } }),
    ]) expect(() => checkAuthorisation(bad, describeSwap(SWAP, bad), port)).toThrow("AUTHORISATION_INVALID");
    const extra = { ...good, entries: [{ signer: MEMBER, root: { ...good.entries[0]!.root, sub: [...good.entries[0]!.root.sub, good.entries[0]!.root.sub[0]!] } }] };
    expect(() => checkAuthorisation(swap(), extra, port)).toThrow("AUTHORISATION_INVALID");
    expect(() => checkAuthorisation(swap(), describeSwap(contractAt("other"), swap()), port)).toThrow("AUTHORISATION_INVALID");
  });
});
