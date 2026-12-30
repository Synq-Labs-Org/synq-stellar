/**
 * Part C3 (TEST_2.md point 3): plain sentences in group-money, group-rules, group-history, own, and shapes/facts.
 * Checks truth in every state, hostile member names, proposed vs signed rules, midnight UTC dates, and future prices.
 */
import { describe, expect, it } from "vitest";
import { coinValue, groupMoney } from "../../../apps/api/src/assistant/tools/group-money.ts";
import { groupRules } from "../../../apps/api/src/assistant/tools/group-rules.ts";
import { groupHistory } from "../../../apps/api/src/assistant/tools/group-history.ts";
import { ASSET_IDS, wire } from "../../../apps/api/src/assistant/tools/kit.ts";
import { dateWords } from "../../../apps/api/src/assistant/options.ts";
import { factDetail, printFact, printTime, type Fact } from "../../../packages/assistant/src/shapes/facts.ts";
import { encodeAssetParams } from "../../../packages/mandate/src/index.ts";
import { baseParams, NOW, POOL_A, poolRule, ZERO_TERMS } from "../../../packages/mandate/test/asset-helpers.ts";
import type { AssetBalances, AssetTermsDto, Mandate } from "../../../packages/schemas/src/index.ts";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const GROUP = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SALT = "bcdfghjk";

function makeCtx(now: Date, ports: Record<string, unknown> = {}, place = "GROUP") {
  let seq = 0;
  const made: Fact[] = [];
  return {
    made,
    deps: wire({
      ports: {
        conversation: { getGroup: async () => ({ id: GROUP }), readEvents: async () => ({ events: [], cursor: "0" }) } as never,
        mandate: { list: async () => [] } as never,
        ...ports,
      },
      people: async () => ({ contacts: [] }),
      openIntents: async () => ({ intents: [], next: null }) as never,
      capabilities: async () => [] as never,
      passages: { find: async () => [] } as never,
    }),
    turn: {
      id: "99999999-9999-4999-8999-999999999999",
      place,
      asker: USER_A,
      groupId: GROUP,
      signal: new AbortController().signal,
      names: {
        salt: SALT,
        person: () => "p_bcdfghjk_b",
        fact: (f: Omit<Fact, "ref">) => {
          const ref = `h_${SALT}_${"bcdfghjklmnpqrstvwxz"[seq++ % 20]}`;
          const full = { ...f, ref } as Fact;
          made.push(full);
          return full;
        },
      },
      looks: [],
      cards: new Map(),
    },
    now,
    userId: USER_A,
    groupId: GROUP,
  };
}

function makeAssetTerms(over: { paused?: boolean; agentRevoked?: boolean; expiresAt?: bigint; agentExpiresAt?: bigint; minLiquidBps?: number; badXdr?: boolean } = {}): AssetTermsDto {
  const params = baseParams({
    assets: [
      {
        maxAction: 100_000_000n,
        maxPeriodSpend: 200_000_000n,
        agentBudget: 500_000_000n,
        minLiquidBps: over.minLiquidBps ?? 2000,
        expenseMaxOp: 0n,
        expenseMaxPeriod: 0n,
      },
      ZERO_TERMS,
    ],
    pools: [poolRule(POOL_A, 0, { maxExposureBps: 5000 })],
    expiresAt: over.expiresAt ?? NOW + 30n * 86_400n,
    agentExpiresAt: over.agentExpiresAt ?? NOW + 10n * 86_400n,
  });
  const encoded = encodeAssetParams(params);
  return {
    hash: encoded.hash,
    paramsXdr: over.badXdr ? "NOT_VALID_XDR" : encoded.xdrHex,
    mode: "USDC_ONLY",
    periodSeconds: 86_400,
    expiresAt: new Date(Number(params.expiresAt) * 1000).toISOString(),
    agentExpiresAt: new Date(Number(params.agentExpiresAt) * 1000).toISOString(),
    approvalDeadline: new Date(Number(params.approvalDeadline) * 1000).toISOString(),
    paused: over.paused ?? false,
    agentRevoked: over.agentRevoked ?? false,
    limits: {
      USDC: { minLiquidBps: over.minLiquidBps ?? 2000, maxActionAtoms: "100000000", maxPeriodSpendAtoms: "200000000", agentBudgetAtoms: "500000000", expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" },
      XLM: { minLiquidBps: 10000, maxActionAtoms: "0", maxPeriodSpendAtoms: "0", agentBudgetAtoms: "0", expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" },
    },
    pools: [{ pool: POOL_A, asset: "USDC", maxExposureBps: 5000 }],
    expensePayee: null,
    members: [
      { userId: USER_A, address: "G" + "A".repeat(55), approved: true },
      { userId: USER_B, address: "G" + "B".repeat(55), approved: false },
    ],
  } as unknown as AssetTermsDto;
}

describe("C3: plain sentences", () => {
  // A price from later than now is no price of now.
  it("refuses a future-dated price in coinValue", () => {
    const ctx = makeCtx(new Date("2026-12-26T12:00:00.000Z"));
    const balances = {
      baseAsset: "USDC",
      ledger: 123,
      value: {
        status: "OK",
        lowAtoms: "100000000",
        highAtoms: "100000000",
        prices: [{ source: "REFLECTOR", pair: "XLM/USD", time: "2030-01-01T00:00:00.000Z" }],
      },
    } as unknown as AssetBalances;
    const draft = coinValue(ctx as never, balances);
    expect(draft.fact.state).toBe("UNKNOWN");
  });

  it("substitutes hostile member names literally without expanding {name} or $-patterns", () => {
    const hostileNames = ["{name}", "$&", "$1", "$'", "$$", "Ada\nEve", "Ada\u202eEvil", "<b>Ada</b>"];
    for (const name of hostileNames) {
      const fact: Fact = {
        ref: `h_${SALT}_b` as Fact["ref"],
        label: "MEMBER_SHARE",
        assetId: null,
        person: `p_${SALT}_b` as Fact["person"],
        source: "LEDGER",
        readAt: "2026-12-26T12:00:00.000Z",
        ledger: 1,
        state: "OK",
        value: { kind: "SENTENCE", words: "{name} has signed the proposed rules." },
      };
      const detail = factDetail(fact, name);
      expect(detail.value).toBe(`${name} has signed the proposed rules.`);
      expect(printFact(fact, "2026-12-26T12:00:00.000Z", name)).toContain(`${name} has signed the proposed rules.`);
    }
  });

  it("marks every proposed rule clearly and never lets it read as signed (coin and vault groups)", async () => {
    const active = makeAssetTerms({ minLiquidBps: 2000 });
    const proposal = makeAssetTerms({ minLiquidBps: 5000 });
    const coinCtx = makeCtx(new Date(Number(NOW) * 1000), {
      assetGroups: {
        holds: async () => true,
        service: { terms: async () => ({ active, proposal, vault: null }) },
      },
    });
    await groupRules(coinCtx as never, { part: "CHANGES", rule: "NONE" } as never);
    const proposed = coinCtx.made.filter((f) => f.label === "RULE_PROPOSED");
    const inForce = coinCtx.made.filter((f) => f.label === "RULE_IN_FORCE");
    expect(proposed.length).toBeGreaterThan(0);
    expect(inForce.length).toBeGreaterThan(0);
    for (const f of proposed) {
      expect(f.value && "words" in f.value ? f.value.words : "").toMatch(/^Proposed, not yet signed: /);
      expect(f.value && "words" in f.value ? f.value.words : "").not.toContain("Your rules:");
    }

    // Older vault group.
    const mandateBase = (version: number, state: string): Mandate => ({
      version,
      state,
      params: {
        asset: ASSET_IDS.USDC,
        minLiquidBps: 2000,
        maxAction: "100000000",
        maxPeriodSpend: "200000000",
        periodSecs: "86400",
        agentBudget: "500000000",
        agentExpiresAt: String(NOW + 10n * 86_400n),
        expiresAt: String(NOW + 30n * 86_400n),
        pools: [],
        debt: null,
        oracleMaxAge: "600",
        oracleMaxDevBps: 500,
      },
      terms: { maxExitDays: 7, horizonDays: 30 },
    } as unknown as Mandate);
    const vaultCtx = makeCtx(new Date(Number(NOW) * 1000), {
      assetGroups: { holds: async () => false },
      mandate: { list: async () => [mandateBase(1, "ACTIVE"), mandateBase(2, "PROPOSED")] },
    });
    await groupRules(vaultCtx as never, { part: "CHANGES", rule: "NONE" } as never);
    const vProposed = vaultCtx.made.filter((f) => f.label === "RULE_PROPOSED");
    expect(vProposed.length).toBeGreaterThan(0);
    for (const f of vProposed) {
      const text = f.value && "words" in f.value ? f.value.words : "";
      expect(text).toMatch(/^Proposed, not yet signed: /);
      expect(text).not.toContain("They end on ");
    }
  });

  it("reports paused, stopped, rules-ended, nothing-held, all-lent, and unreadable terms truthfully", async () => {
    const runMoney = async (assets: AssetBalances["assets"], terms: AssetTermsDto | null | "FAIL") => {
      const ctx = makeCtx(new Date(Number(NOW) * 1000), {
        assetGroups: {
          holds: async () => true,
          service: {
            balances: async () => ({
              baseAsset: "USDC",
              ledger: 1,
              value: { status: "UNKNOWN", reason: "MISSING" },
              assets,
              me: { sharesAtoms: "0", claim: { usdcAtoms: "0", xlmAtoms: "0" } },
            }),
            terms: async () => {
              if (terms === "FAIL") throw new Error("boom");
              return { active: terms, proposal: null, vault: null };
            },
          },
        },
      });
      await groupMoney(ctx as never, { parts: ["HOLDINGS", "LENT_OUT"] } as never);
      return ctx.made;
    };

    const nothingPaused = await runMoney(
      [{ asset: "USDC", heldAtoms: "0", cashAtoms: "0", inPoolsAtoms: "0", reservedExitAtoms: "0" } as never],
      makeAssetTerms({ paused: true }),
    );
    expect(JSON.stringify(nothingPaused)).toContain("today's rules let the agent lend USDC");

    const nothingStopped = await runMoney(
      [{ asset: "USDC", heldAtoms: "0", cashAtoms: "0", inPoolsAtoms: "0", reservedExitAtoms: "0" } as never],
      makeAssetTerms({ agentRevoked: true }),
    );
    expect(JSON.stringify(nothingStopped)).toContain("Nothing is lent out.");

    const nothingEnded = await runMoney(
      [{ asset: "USDC", heldAtoms: "0", cashAtoms: "0", inPoolsAtoms: "0", reservedExitAtoms: "0" } as never],
      makeAssetTerms({ expiresAt: NOW - 1n }),
    );
    expect(JSON.stringify(nothingEnded)).toContain("Nothing is lent out.");

    const unreadable = await runMoney(
      [{ asset: "USDC", heldAtoms: "0", cashAtoms: "0", inPoolsAtoms: "0", reservedExitAtoms: "0" } as never],
      makeAssetTerms({ badXdr: true }),
    );
    expect(JSON.stringify(unreadable)).toContain("Whether the agent may lend is not known.");

    const allLent = await runMoney(
      [{ asset: "USDC", heldAtoms: "500000000", cashAtoms: "0", inPoolsAtoms: "500000000", reservedExitAtoms: "0" } as never],
      makeAssetTerms(),
    );
    expect(allLent.find((f) => f.label === "GROUP_LENT")).toMatchObject({
      state: "OK",
      value: { kind: "MONEY", atoms: "500000000" },
    });
  });

  it("never presents planned, checked-only, or refused agent runs as completed moves", async () => {
    const ctx = makeCtx(new Date("2026-12-26T12:00:00.000Z"), {
      assetGroups: { holds: async () => true },
      agent: {
        list: async () => [
          { verdict: "ALLOW", createdAt: "2026-12-26T11:00:00.000Z" },
          { verdict: "DENY", createdAt: "2026-12-26T10:00:00.000Z" },
          { verdict: "HOLD", createdAt: "2026-12-26T09:00:00.000Z" },
          { verdict: "REFUSED", createdAt: "2026-12-26T08:00:00.000Z" },
        ],
      },
    });
    await groupHistory(ctx as never, { about: "AGENT", limit: 10 } as never);
    expect(ctx.made).toHaveLength(4);
    for (const f of ctx.made) {
      expect(f.state).toBe("UNFINISHED");
    }
  });

  it("formats dates and times cleanly in UTC across midnight", () => {
    expect(printTime("2026-12-26T23:59:59.000Z", "2026-12-27T00:00:01.000Z")).toBe("26 Dec 23:59");
    expect(printTime("2026-12-27T00:00:00.000Z", "2026-12-27T00:00:01.000Z")).toBe("00:00");
    expect(dateWords(new Date("2026-12-26T23:59:59.000Z"))).toBe("26 December 2026");
    expect(dateWords(new Date("2026-12-27T00:00:00.000Z"))).toBe("27 December 2026");
  });
});
