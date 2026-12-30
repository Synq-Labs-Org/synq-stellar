/**
 * LOCAL_UNIT. What the form for new rules stands on: the agent's own end, the written terms, the reviewed pools and
 * the filling of the form. The phone's checks are asked with bytes that differ from what was shown by as little as
 * can be, and must refuse them.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assetOperationSchema, type AssetOperation, type AssetTermsDto } from "@sync-stellar/schemas";
import { setAssetPins } from "../src/lib/asset-groups-check.ts";
import { decodeParams, fromHex } from "../src/lib/asset-groups-params.ts";
import { draftFrom, poolChoices, readDraft, ruleSections } from "../src/lib/asset-groups-rules.ts";
import { checkApproval, checkProposal, reviewedPools, setReviewedPools, type ShownTerms } from "../src/lib/asset-groups-terms.ts";
import { setAgentPublicKey } from "../src/lib/pins.ts";
import { changes } from "../src/views/group/decisions-tab/plain.ts";
import { address, assetNodeEntries, bytes, GROUP, HOLDER, MEMBER, NOW, PINS, POOL, SECONDS, u32, u64 } from "./asset-groups-fixtures.ts";
import { AGENT, firstParams, limit, map, proposal, vec, writtenHash } from "./asset-groups-terms-fixtures.ts";
import { TOKENS } from "../src/lib/pins.ts";
import { REVIEWED_POOL_CODE } from "../src/views/group/start/pools.ts";
import { BLEND_POOL, BLEND_RESERVES, LENDING_POOLS, OWN_POOL, SECOND_POOL, XLM } from "../../../plugins/blend/src/pins.ts";
import { assetRefusal } from "../src/lib/asset-groups-words.ts";
import { ApiFailure } from "../src/lib/api.ts";
import { json } from "./helpers.ts";

const DAY = 86_400;
beforeEach(() => {
  Object.defineProperty(globalThis, "location", { configurable: true, value: { hostname: "localhost" } });
  setAssetPins(PINS);
  setAgentPublicKey(AGENT);
  vi.stubGlobal("fetch", vi.fn(async () => json(assetNodeEntries(GROUP))));
});
afterEach(() => { setAgentPublicKey(null); vi.unstubAllGlobals(); });

const shown: ShownTerms = {
  mode: "MIXED", after: 0, members: [MEMBER, HOLDER], limits: null, pools: [], payee: null, periodSeconds: DAY, approvalDays: 14, expiresDays: 365, price: null,
};
const consent = {
  signatureExpirationLedger: 2000, deadline: null, operationId: null, amounts: null, maxAmounts: null, sharesAtoms: null, minSharesAtoms: null,
  minAmounts: null, rulesHash: null, allowPriced: null,
};
const prepared = (...args: Parameters<typeof proposal>): AssetOperation => assetOperationSchema.parse({ ...proposal(...args), consent });
const propose = (params: ReturnType<typeof firstParams>, terms: Partial<ShownTerms> = {}) => checkProposal(prepared(params), { ...shown, ...terms }, GROUP, MEMBER, NOW);

const hexOf = (params: ReturnType<typeof firstParams>): string => Buffer.from(params.toXdr()).toString("hex");
const hashOf = (hex: string): string => createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex");
const iso = (secs: bigint | number): string => new Date(Number(secs) * 1000).toISOString();

/** The version as a server that tells the truth about these bytes would describe it. */
function told(params: ReturnType<typeof firstParams>, termsText: string | null = null): AssetTermsDto {
  const hex = hexOf(params);
  const p = decodeParams(fromHex(hex));
  const limits = (i: 0 | 1) => {
    const l = p.assets[i];
    return {
      maxActionAtoms: String(l.maxAction), maxPeriodSpendAtoms: String(l.maxPeriodSpend), agentBudgetAtoms: String(l.agentBudget), minLiquidBps: l.minLiquidBps,
      expenseMaxOpAtoms: String(l.expenseMaxOp), expenseMaxPeriodAtoms: String(l.expenseMaxPeriod),
    };
  };
  const price = p.price[0]!;
  const cap = (c: { bps: number; amount: bigint }) => ({ bps: c.bps, amountAtoms: String(c.amount) });
  return {
    hash: hashOf(hex), paramsXdr: hex, version: p.version, mode: p.mode, members: p.members.map((address) => ({ address, userId: null, approved: false })),
    limits: { USDC: limits(0), XLM: limits(1) },
    pools: p.pools.map((r) => ({ pool: r.pool, asset: r.asset === 0 ? "USDC" as const : "XLM" as const, maxExposureBps: r.maxExposureBps, wasmHash: r.wasmHash })),
    expensePayee: p.expensePayee[0] ?? null,
    price: {
      pricedDeposit: price.pricedDeposit, haircutBps: price.haircutBps, maxDivergenceBps: price.maxDivergenceBps, minRate: String(price.minRate),
      maxRate: String(price.maxRate), op: cap(price.op), member: cap(price.member), period: cap(price.period), lifeBps: price.lifeBps, xlmMinBps: price.xlmMinBps, xlmMaxBps: price.xlmMaxBps,
    },
    periodSeconds: Number(p.periodSecs), agent: p.agent, approvalDeadline: iso(p.approvalDeadline), expiresAt: iso(p.expiresAt),
    agentExpiresAt: iso(p.agentExpiresAt), termsText, summary: "", changes: null,
  };
}
const approve = (params: ReturnType<typeof firstParams>, said: AssetTermsDto) => checkApproval(hexOf(params), hashOf(hexOf(params)), { ...said, hash: hashOf(hexOf(params)) }, "MIXED", GROUP, NOW);

import { judgePool, POOL_WARNINGS } from "../../../packages/asset-groups/src/reviewed-pools.ts";

describe("the agent's own end", () => {
  const ending = (secs: number) => firstParams({ fields: { agent_expires_at: u64(secs) } });
  const inAMonth = SECONDS + 30 * DAY;

  it("is proposed where it is the one asked for, and refused where it is another", async () => {
    await expect(propose(ending(inAMonth), { agentExpiresDays: 30 })).resolves.toBeTruthy();
    await expect(propose(ending(inAMonth + DAY), { agentExpiresDays: 30 })).rejects.toThrow(/agent keeps its powers/);
    await expect(propose(ending(inAMonth), {})).rejects.toThrow(/agent keeps its powers/);
  });

  it("is never later than the rules' own end, however little", async () => {
    await expect(propose(ending(SECONDS + 365 * DAY + 1), { agentExpiresDays: 365 })).rejects.toThrow(/agent keeps its powers/);
  });

  it("is signed where the bytes end the agent when the screen says, and refused one second apart", async () => {
    const real = ending(inAMonth);
    await expect(approve(real, told(real))).resolves.toBeTruthy();
    for (const off of [1, -1]) {
      await expect(approve(ending(inAMonth + off), told(real))).rejects.toThrow(/agent stops/);
    }
  });

  it("is said in the signing words with what it means", () => {
    const rows = ruleSections(decodeParams(fromHex(hexOf(ending(inAMonth)))), (who) => who, NOW).flatMap((s) => s.rows.map((r) => r.join(": ")));
    expect(rows.join("\n")).toMatch(/The agent stops: .*2027/);
    expect(rows.join("\n")).toMatch(/neither lends nor brings lent money back\. Members can still leave with their share/);
  });

  it("is said among the changes, with what it means, when it moves", () => {
    const may = (secs: number) => decodeParams(fromHex(hexOf(firstParams({ fields: { assets: vec([limit(1n), limit()]), agent_expires_at: u64(secs) } }))));
    for (const [a, b] of [[SECONDS + 365 * DAY, inAMonth], [inAMonth, SECONDS + 365 * DAY]] as const) {
      const [found] = changes(may(a), may(b), (who) => who);
      expect(found).toMatchObject({ title: "Change when the agent stops", risk: true });
      expect(found!.label).toMatch(/neither lends nor brings lent money back; members can still leave with their share/);
    }
  });
});

describe("written terms", () => {
  const words = "  Mei pays the deposit back first.\nAsk before September. ";
  const read = (terms: string) => readDraft({ ...draftFrom(null), terms }, "MIXED");

  it("come into the form only as the words already in force", () => {
    expect(draftFrom(null).terms).toBe("");
    expect(draftFrom(told(firstParams(), words)).terms).toBe(words);
    expect(draftFrom(told(firstParams(), "No further written terms.")).terms).toBe("");
  });

  it("are taken exactly as typed, and nothing is sent where nothing is typed", () => {
    expect(read(words).terms.termsText).toBe(words);
    expect(read(" \n ").terms).not.toHaveProperty("termsText");
    expect(read("x".repeat(4000)).problems).toEqual([]);
    expect(read("x".repeat(4001)).problems.join()).toMatch(/at most 4000/);
    for (const hidden of ["a\u0000b", "pay \u202e001"]) expect(read(hidden).problems.join()).toMatch(/hidden control or text-direction/);
  });

  it("are hashed by the phone from what was typed, and refused where one byte differs", async () => {
    const holding = (text: string) => firstParams({ fields: { terms_hash: bytes(writtenHash(text)) } });
    await expect(propose(holding(words), { termsText: words })).resolves.toBeTruthy();
    await expect(propose(holding(words.replace("Mei", "Mai")), { termsText: words })).rejects.toThrow(/written terms are not the ones you entered/);
    await expect(propose(holding(words), {})).rejects.toThrow(/written terms are not the ones you entered/);
  });

  it("are carried on only where they are the words the members signed", async () => {
    const holding = firstParams({ fields: { terms_hash: bytes(writtenHash(words)) } });
    await expect(propose(holding, { termsText: words, wordsInForce: writtenHash(words) })).resolves.toBeTruthy();
    await expect(propose(holding, { termsText: words, wordsInForce: writtenHash(`${words}!`) })).rejects.toThrow(/not the ones the rules in force hold/);
  });
});

describe("a lending pool", () => {
  const CODE = "5c".repeat(32);
  const nearly = `${CODE.slice(0, -1)}d`;
  const listed = [{ pool: POOL, codeHash: CODE, coins: [TOKENS.USDC] }];
  const lending = (wasmHash = CODE, asset = 0) => firstParams({ fields: { pools: vec([map({ pool: address(POOL), wasm_hash: bytes(wasmHash), asset: u32(asset), max_exposure_bps: u32(100) })]) } });
  const asked = { pools: [{ pool: POOL, asset: "USDC" as const, maxExposureBps: 100 }] };
  beforeEach(() => setReviewedPools(listed));
  afterEach(() => setReviewedPools(null));

  it("is on the build's own list, the same one the server holds pools to", () => {
    setReviewedPools(null);
    const [main, ...more] = reviewedPools();
    expect([main!.pool, main!.codeHash, main!.coins]).toEqual([BLEND_POOL.address, BLEND_POOL.wasmHash, [TOKENS.USDC, TOKENS.XLM]]);
    expect(more.map(({ pool, codeHash, coins }) => [pool, codeHash, coins]))
      .toEqual([SECOND_POOL, OWN_POOL].map((p) => [p.address, BLEND_POOL.wasmHash, p.coins]));
    // The server's list holds every reserve of the pool; the two coins a group can hold are among them.
    expect(BLEND_RESERVES.map((r) => r.address as string)).toEqual(expect.arrayContaining([TOKENS.USDC, TOKENS.XLM]));
    expect(BLEND_POOL.wasmHash).toBe(REVIEWED_POOL_CODE);
  });

  it("warns a signer about each pool in the words the server's review uses", () => {
    setReviewedPools(null);
    const listedWarnings = reviewedPools().map((p) => [p.pool, p.name, [...p.warnings!].sort()]);
    const served = LENDING_POOLS.map((pin) => [pin.address, pin.name, judgePool(pin, XLM, { codeChanged: true } as never).warnings.map((w) => POOL_WARNINGS[w]).sort()]);
    expect(listedWarnings).toEqual(served);
  });

  it("is proposed with the listed code, and refused with code one byte off", async () => {
    await expect(propose(lending(), asked)).resolves.toBeTruthy();
    await expect(propose(lending(nearly), asked)).rejects.toThrow(/does not run the code Sync reviewed/);
  });

  it("is refused where it is not on the list, or not for that coin", async () => {
    await expect(propose(lending(CODE, 1), { pools: [{ ...asked.pools[0]!, asset: "XLM" }] })).rejects.toThrow(/not one Sync has reviewed/);
    setReviewedPools([]);
    await expect(propose(lending(), asked)).rejects.toThrow(/not one Sync has reviewed/);
    // Rules that leave it out are signed as before.
    await expect(propose(firstParams())).resolves.toBeTruthy();
  });

  it("is refused at signing even where the server describes the bytes truthfully", async () => {
    await expect(approve(lending(), told(lending()))).resolves.toBeTruthy();
    await expect(approve(lending(nearly), told(lending()))).rejects.toThrow(/code of a lending pool differs/);
    await expect(approve(lending(nearly), told(lending(nearly)))).rejects.toThrow(/does not run the code Sync reviewed/);
  });

  it("is offered to the form by name, coin, address and code, only where the phone's list has it too", () => {
    const pool = (coin: string, codeHash = CODE) => ({ pool: POOL, name: "Fixture pool", coin, codeHash, takesDeposits: true });
    const found = poolChoices({ coins: [{ asset: "USDC", pools: [pool(TOKENS.USDC), pool(TOKENS.USDC, nearly)] }, { asset: "XLM", pools: [pool(TOKENS.XLM)] }] });
    expect(found).toEqual([{ ...pool(TOKENS.USDC), asset: "USDC" }]);
    expect(poolChoices(null)).toEqual([]);
  });

  it("has its own words where the server refuses it", () => {
    expect(assetRefusal(new ApiFailure("CAPABILITY_UNAVAILABLE", 503, null, "pool_unreviewed"))).toMatch(/not one Sync has reviewed. Remove it/);
  });
});

describe("too short a time to sign", () => {
  it("is refused in words that say who is waited for and how long", () => {
    expect(assetRefusal(new ApiFailure("REQUEST_INVALID", 400, null, "sign_time_holder"))).toMatch(/former member still holds part of the money, so give at least 8 days/);
  });
});
