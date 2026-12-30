/** LOCAL_UNIT. What the state of a lending pool allows, and the rules drafted to spread over two. */
import { describe, expect, it } from "vitest";
import type { BlendPoolFacts, BlendReserveFacts } from "../../../plugins/blend/src/index.ts";
import { BLEND_POOL, CIRCLE_USDC, MAIN_POOL, OWN_POOL, SECOND_POOL, XLM } from "../../../plugins/blend/src/index.ts";
import type { AssetReviewedPools, AssetTermsDto } from "../../schemas/src/index.ts";
import { judgePool, reviewPool, splitDraft } from "../src/index.ts";

const reserve = (address: string, over: Partial<BlendReserveFacts> = {}): BlendReserveFacts => ({
  address, asset: "x", decimals: 7, enabled: true, cFactor: 1n, lFactor: 1n, maxUtil: 9_500_000n,
  suppliedAtoms: 1_000_000_000n, borrowedAtoms: 500_000_000n, cashAtoms: 500_000_000n, freeAtoms: 500_000_000n,
  utilisation7: 5_000_000n, supplyAprWad: 0n, borrowAprWad: 0n, oraclePriceAtoms: 10_000_000n, oracleFeedTime: 1000n,
  ledgerTime: 1005n, ...over,
});
const facts = (over: Partial<BlendPoolFacts> = {}, coin: Partial<BlendReserveFacts> = {}): BlendPoolFacts => ({
  codeChanged: false, codeHash: BLEND_POOL.wasmHash, admin: MAIN_POOL.admin, oracle: MAIN_POOL.oracle.address, status: 1,
  backstop: { tokens: 1n, blnd: 1n, usdc: 1n, meetsMinimum: true, q4wPct: 0n },
  reserves: MAIN_POOL.reserves.map((r) => reserve(r.address, r.address === XLM ? coin : {})),
  ...over,
} as BlendPoolFacts);
const judge = (over?: Partial<BlendPoolFacts>, coin?: Partial<BlendReserveFacts>) => judgePool(MAIN_POOL, XLM, facts(over, coin));

describe("the review of a lending pool", () => {
  it("passes a healthy pool, with what to know about it", () => {
    expect(judge()).toMatchObject({ verdict: "OK", refusals: [], warnings: ["PRICES_SET_BY_HAND", "ONE_KEY_ADMIN"] });
  });

  it.each([
    ["frozen", { status: 4 }, {}, "NOT_ACTIVE", "LEAVE"],
    ["on ice", { status: 2 }, {}, "NOT_ACTIVE", "LEAVE"],
    ["a new admin", { admin: OWN_POOL.admin }, {}, "ADMIN_CHANGED", "LEAVE"],
    ["another price source", { oracle: OWN_POOL.oracle.address }, {}, "PRICE_SOURCE_CHANGED", "LEAVE"],
    ["a small backstop", { backstop: { tokens: 1n, blnd: 1n, usdc: 1n, meetsMinimum: false, q4wPct: 0n } }, {}, "BACKSTOP_SMALL", "LEAVE"],
    ["some of the backstop leaving", { backstop: { tokens: 1n, blnd: 1n, usdc: 1n, meetsMinimum: true, q4wPct: 2_500_000n } }, {}, "BACKSTOP_LEAVING", "NO_NEW"],
    ["most lent", {}, { utilisation7: 9_200_000n }, "TOO_LENT", "NO_NEW"],
    ["nearly all lent", {}, { utilisation7: 9_900_000n }, "TOO_LENT", "LEAVE"],
    ["the coin switched off", {}, { enabled: false }, "COIN_OFF", "NO_NEW"],
    ["no price", {}, { oraclePriceAtoms: null }, "NO_PRICE", "NO_NEW"],
    ["a price of nothing", {}, { oraclePriceAtoms: 0n }, "NO_PRICE", "NO_NEW"],
    ["an old price", {}, { oracleFeedTime: 1n, ledgerTime: 90_000n }, "NO_PRICE", "LEAVE"],
    ["books that do not add up", {}, { suppliedAtoms: 2_000_000_000n }, "BOOKS_SHORT", "LEAVE"],
    ["a figure not read", {}, { cashAtoms: null }, "UNREADABLE", "NO_NEW"],
    ["a backstop not read", { backstop: null }, {}, "UNREADABLE", "NO_NEW"],
  ] as const)("refuses %s", (_name, over, coin, why, verdict) => {
    expect(judge(over, coin)).toMatchObject({ verdict, refusals: [why] });
  });

  it("takes nothing new into a pool that is not on the list, and asks the chain nothing about it", async () => {
    const answer = await reviewPool({} as never, `C${"A".repeat(55)}`, XLM);
    expect(answer).toMatchObject({ verdict: "NO_NEW", refusals: ["NOT_LISTED"] });
  });

  it("leaves a pool whose code changed", () => {
    expect(judge({ codeChanged: true })).toMatchObject({ verdict: "LEAVE", refusals: ["CODE_CHANGED"] });
  });
});

const zero = { maxActionAtoms: "0", maxPeriodSpendAtoms: "0", agentBudgetAtoms: "0", minLiquidBps: 0, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" };
const NOW = Date.parse("2027-01-01T00:00:00Z");
const active = (pools: AssetTermsDto["pools"], usdc = "1000") => ({
  members: [{ address: "A", userId: "u1", approved: true }, { address: "B", userId: "u2", approved: true }],
  limits: { USDC: { ...zero, maxActionAtoms: usdc, maxPeriodSpendAtoms: usdc, agentBudgetAtoms: usdc, minLiquidBps: 2000 }, XLM: zero },
  pools, expensePayee: null, price: null, periodSeconds: 86_400, termsText: "No further written terms.",
  expiresAt: "2027-01-31T00:00:00Z", agentExpiresAt: "2027-01-11T00:00:00Z",
} as unknown as AssetTermsDto);
const reviewed = (takes: boolean): AssetReviewedPools => ({ coins: [{ asset: "USDC", pools: [MAIN_POOL, OWN_POOL].map((p) => (
  { pool: p.address, name: p.name, coin: CIRCLE_USDC, codeHash: BLEND_POOL.wasmHash, takesDeposits: takes })) }] });
const named = { pool: MAIN_POOL.address, asset: "USDC" as const, maxExposureBps: 8000, wasmHash: BLEND_POOL.wasmHash };

describe("rules drafted to spread over two pools", () => {
  it("keeps everything and adds a second pool, each capped at half and a little", () => {
    expect(splitDraft(active([named]), reviewed(true), NOW)).toEqual({
      memberIds: ["u1", "u2"],
      limits: { USDC: { ...zero, maxActionAtoms: "1000", maxPeriodSpendAtoms: "1000", agentBudgetAtoms: "1000", minLiquidBps: 2000 } },
      pools: [MAIN_POOL, OWN_POOL].map((p) => ({ pool: p.address, asset: "USDC", maxExposureBps: 4500 })),
      periodSeconds: 86_400, approvalDays: 8, expiresDays: 30, agentExpiresDays: 10,
    });
  });

  it("never raises a pool past what was signed, and says so where that leaves too little room", () => {
    const lower = splitDraft(active([{ ...named, maxExposureBps: 4200 }]), reviewed(true), NOW);
    expect(typeof lower === "object" && lower.pools.map((p) => [p.pool, p.maxExposureBps])).toEqual([[MAIN_POOL.address, 4200], [OWN_POOL.address, 4500]]);
    expect(splitDraft(active([{ ...named, maxExposureBps: 3999 }]), reviewed(true), NOW)).toBe("TOO_LITTLE_ROOM");
  });

  it("drafts nothing with two already, with no second pool taking money, or for a coin the agent may not lend", () => {
    const other = { ...named, pool: SECOND_POOL.address };
    expect(splitDraft(active([named, other]), reviewed(true), NOW)).toBe("NOTHING");
    expect(splitDraft(active([named]), reviewed(false), NOW)).toBe("NOTHING");
    expect(splitDraft(active([named], "0"), reviewed(true), NOW)).toBe("NOTHING");
  });
});
