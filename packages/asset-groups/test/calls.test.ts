/**
 * LOCAL_UNIT. The calls the server builds, compared with signatures read from a local build of the contracts
 * (fixtures/interface.json). Nothing is executed: this shows names, order and types, not behaviour.
 */
import { readFileSync } from "node:fs";
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { Refusal } from "@sync-stellar/domain";
import {
  action, bytes32, mandate, NOW, position, POOL_A, POOL_B, snapshot, TOKEN, UNIT, USDC, VAULT, XLM, AUTHORITY, MEMBERS,
} from "../../kernel/test/asset-fixtures.ts";
import * as calls from "../src/calls.ts";
import { contractError } from "../src/errors.ts";
import { assetsOf, requireAsset, type AssetGroup } from "../src/types.ts";

interface Signatures { functions: Record<string, [string, string][]>; types: Record<string, unknown> }
const built = JSON.parse(readFileSync(new URL("./fixtures/interface.json", import.meta.url), "utf8")) as { contracts: Record<"vault" | "mandate" | "authority", Signatures> };

const group: AssetGroup = {
  groupId: "g", chainGroupId: bytes32(1), mode: "MIXED", interfaceVersion: 1, registryVersion: 1, usdc: USDC, xlm: XLM, founders: [...MEMBERS],
  pricedAllowed: false, addresses: { mandate: POOL_B, authority: AUTHORITY, vault: VAULT }, hashes: { mandate: bytes32(3), authority: bytes32(4), vault: bytes32(5) },
  ready: true,
};
const me = MEMBERS[0];
const h = bytes32(6);
const every: calls.Call[] = [
  calls.depositOne(group, { member: me, asset: "XLM", amount: 5n, minShares: 1n, mandateHash: h, deadline: 9n, opId: h, allowPriced: false }),
  calls.depositBoth(group, { member: me, maxUsdc: 5n, maxXlm: 6n, take: [5n, 0n], minShares: 1n, mandateHash: h, deadline: 9n, opId: h }),
  calls.redeemInKind(group, { member: me, shares: 1n, minUsdc: 0n, minXlm: 0n, forfeit: [{ leg: "FREE", asset: "USDC" }, { leg: "POOL", pool: POOL_A, asset: "XLM" }], opId: h }),
  calls.requestRedeem(group, { member: me, shares: 1n, minUsdc: 0n, minXlm: 0n, deadline: 9n, opId: h }),
  calls.unwindForExit(group, me, h, POOL_A, "USDC"),
  calls.cancelRedeem(group, me, me, h),
  calls.payOutFormer(group, me, MEMBERS[1]),
  calls.propose(group, me, xdr.ScVal.scvMap([])),
  calls.approve(group, me, h),
  calls.pause(group, me),
  calls.revokeAgent(group, me),
];
const wireType = (declared: string) => (declared.startsWith("BytesN") ? "bytes32" : ["Address", "U32", "U64", "I128", "Bool"].includes(declared) ? declared.toLowerCase() : "scval");

describe("member calls", () => {
  it("name the contract's functions and arguments in its order and types", () => {
    for (const call of every) {
      const contract = call.contract === VAULT ? built.contracts.vault : built.contracts.mandate;
      expect([call.fn, call.args.map((a) => [a.name, a.type])]).toEqual([call.fn, contract.functions[call.fn]!.map(([name, type]) => [name, wireType(type)])]);
    }
  });

  it("transfer only the member's own money into the group's vault, in the token named", () => {
    for (const call of every) {
      for (const t of call.transfers) {
        expect([t.from, t.to, [USDC, XLM].includes(t.token)]).toEqual([me, VAULT, true]);
      }
      if (!call.fn.startsWith("deposit")) expect(call.transfers).toEqual([]);
    }
    // Nothing is transferred of an asset of which nothing is taken.
    expect(every[1]!.transfers).toEqual([{ token: USDC, from: me, to: VAULT, amount: 5n }]);
  });

  it("encodes a forfeited leg as the contract's enum", () => {
    expect(built.contracts.vault.types.Leg).toEqual(["Free", "Reserved", "Pool"]);
    const forfeit = every[2]!.args.find((a) => a.name === "forfeit")!.val;
    expect(scValToNative(forfeit)).toEqual([["Free", 0], ["Pool", POOL_A, 1]]);
  });
});

describe("contract refusals", () => {
  it("names every error number as the contracts declare it", () => {
    const declared = [...Object.entries(built.contracts.vault.types).filter(([k]) => k.endsWith("Error")), ["Error", built.contracts.mandate.types.Error]]
      .flatMap(([, list]) => list as [string, number][]);
    expect(declared.length).toBeGreaterThan(70);
    for (const [name, code] of declared) {
      expect(contractError(new Refusal("READ_FAILED", { error: `HostError: Error(Contract, #${code})` }))).toBe(name);
    }
    expect(contractError(new Refusal("READ_FAILED", { error: "Error(Contract, #7)" }))).toBeNull();
  });
});

describe("the asset of a one-asset group", () => {
  it("is the only one accepted", () => {
    expect([assetsOf("USDC_ONLY"), assetsOf("XLM_ONLY"), assetsOf("MIXED")]).toEqual([["USDC"], ["XLM"], ["USDC", "XLM"]]);
    for (const [mode, other] of [["USDC_ONLY", "XLM"], ["XLM_ONLY", "USDC"]] as const) {
      expect(() => requireAsset(mode, other)).toThrowError(expect.objectContaining({ code: "ASSET_MISMATCH" }));
    }
  });
});

describe("agent tickets", () => {
  const agentGroup = { ...group, mode: "USDC_ONLY" as const };
  const extra = { lease: 1n, snapshotHash: h, planHash: h };
  const json = (plan: ReturnType<typeof action>) => ({ ...plan, amount: String(plan.amount), minEffect: String(plan.minEffect), deadline: String(plan.deadline) });
  const ticket = (plan: unknown, over: { snapshot?: unknown; mandate?: unknown } = {}) =>
    calls.agentTicket(agentGroup, plan, over.mandate ?? mandate(), over.snapshot ?? snapshot(), NOW, extra);
  const refused = (run: () => unknown, field: string) => expect(run).toThrowError(expect.objectContaining({ detail: expect.objectContaining({ field }) }));

  it("has the contract's ticket fields and names the asset by its token", () => {
    const made = ticket(json(action("USDC_ONLY")));
    const fields = (built.contracts.vault.types.Ticket as [string, string][]).map(([name]) => name);
    const map = made as Extract<xdr.ScVal, { type: "scvMap" }>;
    expect(map.map!.map((e) => (e.key as Extract<xdr.ScVal, { type: "scvSymbol" }>).sym.toString())).toEqual([...fields].sort());
    expect((scValToNative(made) as { asset: string }).asset).toBe(TOKEN[0]);
  });

  it("builds a pool withdrawal only with a minimum of at least the amount", () => {
    const full = action("USDC_ONLY", "WITHDRAW", { minEffect: 60n * UNIT });
    expect((scValToNative(ticket(json(full))) as { min_effect: bigint }).min_effect).toBe(60n * UNIT);
    for (const minEffect of [0n, 1n, 60n * UNIT - 1n]) refused(() => ticket(json({ ...full, minEffect })), "minEffect");
    // More than the amount passes this check and is refused by the rules: no withdrawal can yield more than it takes.
    refused(() => ticket(json({ ...full, minEffect: 60n * UNIT + 1n })), "MIN_EFFECT_TOO_LOW");
  });

  it("refuses what the terms do not allow, extra fields and a third open position", () => {
    expect(() => ticket({ ...json(action("USDC_ONLY")), recipient: MEMBERS[1] })).toThrow(Refusal);
    refused(() => ticket(json(action("USDC_ONLY", "SUPPLY", { asset: XLM }))), "ASSET_NOT_ALLOWED");
    refused(() => ticket(json(action("USDC_ONLY", "SUPPLY", { vault: POOL_B }))), "vault");
    const two = [position("USDC_ONLY", MEMBERS[1], 0), position("USDC_ONLY", MEMBERS[2], 0), position("USDC_ONLY", POOL_A, 0, { bTokens: 0n })];
    refused(() => ticket(json(action("USDC_ONLY")), { snapshot: snapshot("USDC_ONLY", { positions: two }) }), "TOO_MANY_POOLS");
    refused(() => ticket(json(action("USDC_ONLY")), { mandate: mandate("USDC_ONLY", { paused: true }) }), "PAUSED");
  });
});
