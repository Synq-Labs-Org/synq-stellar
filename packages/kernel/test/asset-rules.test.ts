import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { I128_MAX } from "@sync-stellar/domain";
import {
  ASSET_DENY_REASONS, evaluateAssetAction, holdersApproved, parseAssetAction, pricedDepositConsent,
  type AssetActionPlan, type AssetMandate, type AssetMandateTermsView,
} from "../src/index.ts";
import { encodeAssetParams, type AssetMandateParams } from "../../mandate/src/index.ts";
import { LIMIT, LIMIT as LIMIT_TERMS, baseParams, contract, poolRule } from "../../mandate/test/asset-helpers.ts";
import {
  AGENT, DAY, MEMBERS, NOW, PAYEE, POOL_A, POOL_B, TERMS, UNIT, VAULT, action, evaluate, mandate, position,
  reasons, snapshot, TOKEN, USDC,
} from "./asset-fixtures.ts";

const withParams = (params: AssetMandateParams, over: Partial<AssetMandate> = {}): AssetMandate => ({
  params, hash: encodeAssetParams(params).hash, epoch: 1, paused: false, agentRevoked: false, ...over,
});

describe("asset kernel allows each action by asset and mode", () => {
  it("allows SUPPLY, WITHDRAW and EXPENSE in USDC_ONLY, XLM_ONLY and MIXED", () => {
    for (const mode of ["USDC_ONLY", "XLM_ONLY", "MIXED"] as const) {
      const asset = mode === "XLM_ONLY" ? 1 : 0;
      const held = mode === "MIXED" ? 1_200n * UNIT : 1_100n * UNIT;
      const spent = mode === "MIXED" ? 1_190n * UNIT : 1_090n * UNIT;
      const supply = evaluate(mode, action(mode, "SUPPLY", { asset: TOKEN[asset], amount: 60n * UNIT, minEffect: 60n * UNIT }));
      expect(supply).toEqual({
        verdict: "ALLOW",
        effect: { action: "SUPPLY", asset, gain: 60n * UNIT, held, position: 160n * UNIT },
      });
      const withdraw = evaluate(mode, action(mode, "WITHDRAW", { asset: TOKEN[asset], pool: POOL_A, amount: 40n * UNIT, minEffect: 40n * UNIT }));
      expect(withdraw).toEqual({
        verdict: "ALLOW",
        effect: { action: "WITHDRAW", asset, receipt: 40n * UNIT, position: 60n * UNIT },
      });
      const expense = evaluate(mode, action(mode, "EXPENSE", { asset: TOKEN[asset], pool: PAYEE, amount: 10n * UNIT }));
      expect(expense).toEqual({
        verdict: "ALLOW",
        effect: { action: "EXPENSE", asset, paid: 10n * UNIT, held: spent },
      });
    }
  });

  it("checks each position by (pool, asset): a MIXED pool has two separate legs", () => {
    const snap = snapshot("MIXED");
    // Supply USDC to POOL_A: only the USDC leg grows; the XLM leg of the same pool is untouched.
    const d = evaluate("MIXED", action("MIXED", "SUPPLY", { asset: TOKEN[0], pool: POOL_A, amount: 60n * UNIT, minEffect: 60n * UNIT }), { snapshot: snap });
    expect(d).toEqual({ verdict: "ALLOW", effect: { action: "SUPPLY", asset: 0, gain: 60n * UNIT, held: 1_200n * UNIT, position: 160n * UNIT } });
    // Withdraw XLM from the same pool works and is bounded by the XLM leg (100), not the USDC leg (now 160).
    const w = evaluate("MIXED", action("MIXED", "WITHDRAW", { asset: TOKEN[1], pool: POOL_A, amount: 100n * UNIT, minEffect: 100n * UNIT }), { snapshot: snap });
    expect(w).toEqual({ verdict: "ALLOW", effect: { action: "WITHDRAW", asset: 1, receipt: 100n * UNIT, position: 0n } });
    expect(reasons(evaluate("MIXED", action("MIXED", "WITHDRAW", { asset: TOKEN[1], pool: POOL_A, amount: 101n * UNIT }), { snapshot: snap }))).toEqual(["POSITION_INSUFFICIENT"]);
    // POOL_A/1 is in the mandate, POOL_B/1 is not.
    expect(reasons(evaluate("MIXED", action("MIXED", "SUPPLY", { asset: TOKEN[1], pool: POOL_B, amount: 10n * UNIT })))).toEqual(["POOL_NOT_ALLOWED"]);
  });

  it("allows a deadline exactly at now and refuses one second later", () => {
    const plan = action("USDC_ONLY", "SUPPLY", { deadline: NOW });
    expect(evaluate("USDC_ONLY", plan).verdict).toBe("ALLOW");
    expect(reasons(evaluate("USDC_ONLY", plan, { now: NOW + 1n }))).toEqual(["DEADLINE_PASSED"]);
  });
});

describe("asset kernel refusal conditions by reason", () => {
  it("denies binding mismatches and malformed inputs by default", () => {
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { networkId: "11".repeat(32) })))).toEqual(["NETWORK_MISMATCH"]);
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { vault: contract(98) })))).toEqual(["VAULT_MISMATCH"]);
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { mandateHash: "11".repeat(32) })))).toEqual(["MANDATE_HASH_MISMATCH"]);
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { epoch: 2 })))).toEqual(["EPOCH_MISMATCH"]);
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { agent: contract(98) })))).toEqual(["AGENT_MISMATCH"]);
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY"), { snapshot: snapshot("USDC_ONLY", { mode: "MIXED" }) }))).toEqual(["MODE_MISMATCH"]);
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY"), { mandate: { ...mandate("USDC_ONLY"), epoch: 2 } }))).toEqual(["EPOCH_MISMATCH"]);
    for (const bad of [null, undefined, 1, "x", [], { ...action("USDC_ONLY", "SUPPLY"), extra: 1 }]) {
      expect(reasons(evaluate("USDC_ONLY", bad))).toEqual(["INVALID_ACTION"]);
    }
    for (const bad of [null, 1, "x", [], { ...mandate("USDC_ONLY"), hash: "nope" }, { ...mandate("USDC_ONLY"), paused: "no" }]) {
      expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY"), { mandate: bad }))).toContain("INVALID_MANDATE");
    }
    for (const bad of [null, 1, [], { ...snapshot("USDC_ONLY"), free: [1n, -1n] }, { ...snapshot("USDC_ONLY"), earmarked: [2000n * UNIT, 0n] },
      { ...snapshot("USDC_ONLY"), totalShares: 1n, lockedShares: 2n }, { ...snapshot("USDC_ONLY"), positions: [position("USDC_ONLY", POOL_A, 0), position("USDC_ONLY", POOL_A, 0)] }]) {
      expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY"), { snapshot: bad }))).toContain("INVALID_SNAPSHOT");
    }
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY"), { now: -1n }))).toContain("INVALID_SNAPSHOT");
  });

  it("denies pause, revocation and expiry on any action", () => {
    for (const [kind, asset] of [["SUPPLY", 0], ["WITHDRAW", 0], ["EXPENSE", 0]] as const) {
      const plan = action("USDC_ONLY", kind, { asset: TOKEN[asset], pool: kind === "EXPENSE" ? PAYEE : POOL_A, deadline: TERMS.USDC_ONLY.expiresAt });
      expect(reasons(evaluate("USDC_ONLY", plan, { mandate: mandate("USDC_ONLY", { paused: true }) }))).toEqual(["PAUSED"]);
      expect(reasons(evaluate("USDC_ONLY", plan, { mandate: mandate("USDC_ONLY", { agentRevoked: true }) }))).toEqual(["AGENT_REVOKED"]);
      expect(reasons(evaluate("USDC_ONLY", plan, { now: TERMS.USDC_ONLY.expiresAt }))).toEqual(["EXPIRED", "AGENT_EXPIRED"]);
      expect(reasons(evaluate("USDC_ONLY", plan, { now: TERMS.USDC_ONLY.agentExpiresAt }))).toEqual(["AGENT_EXPIRED"]);
      // Isolate mandate expiry with terms whose agent outlasts the mandate.
      const longer = { ...TERMS.USDC_ONLY, expiresAt: NOW + 10n * DAY, agentExpiresAt: NOW + 20n * DAY };
      const longerMandate = withParams(longer);
      const longerPlan = { ...plan, mandateHash: longerMandate.hash, deadline: longer.expiresAt };
      expect(reasons(evaluate("USDC_ONLY", longerPlan, { mandate: longerMandate, now: longer.expiresAt }))).toEqual(["EXPIRED"]);
    }
    // The same decisions are made with an empty vault snapshot: no balance or fee is needed to refuse or stop.
    const empty = snapshot("USDC_ONLY", { free: [0n, 0n], positions: [], totalShares: 1_000n * UNIT });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "WITHDRAW"), { snapshot: empty, mandate: mandate("USDC_ONLY", { paused: true }) }))).toContain("PAUSED");
  });

  it("denies action, asset, deadline, nonce and amount faults", () => {
    const unknown = { ...action("USDC_ONLY", "SUPPLY"), action: "SWAP" } as unknown as AssetActionPlan;
    expect(reasons(evaluate("USDC_ONLY", unknown))).toEqual(["ACTION_NOT_ALLOWED"]);
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { asset: TOKEN[1] })))).toEqual(["ASSET_NOT_ALLOWED"]);
    expect(reasons(evaluate("XLM_ONLY", action("XLM_ONLY", "SUPPLY", { asset: TOKEN[0] })))).toEqual(["ASSET_NOT_ALLOWED"]);
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { deadline: NOW - 1n })))).toEqual(["DEADLINE_PASSED"]);
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY"), { snapshot: snapshot("USDC_ONLY", { usedNonces: [action("USDC_ONLY").nonce] }) }))).toEqual(["NONCE_USED"]);
    for (const amount of [0n, -1n, I128_MAX + 1n]) {
      expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { amount })))).toContain("BAD_AMOUNT");
    }
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { minEffect: -1n })))).toEqual(["BAD_AMOUNT"]);
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { minEffect: I128_MAX + 1n })))).toContain("BAD_AMOUNT");
  });

  it("refuses an expense without a payee and a target other than the fixed payee", () => {
    const noPayee = baseParams({ expensePayee: [] });
    const customNoPayee = withParams(noPayee);
    const plan = action("USDC_ONLY", "EXPENSE", { pool: PAYEE, mandateHash: customNoPayee.hash });
    expect(reasons(evaluate("USDC_ONLY", plan, { mandate: customNoPayee }))).toEqual(["ACTION_NOT_ALLOWED"]);
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "EXPENSE", { pool: contract(55) })))).toEqual(["EXPENSE_DENIED"]);
    // A payee that is the vault, a token or the agent is refused by the kernel too.
    for (const forbidden of [VAULT, TERMS.USDC_ONLY.usdc, TERMS.USDC_ONLY.xlm, AGENT]) {
      const m: AssetMandate = {
        ...mandate("USDC_ONLY"), hash: "ab".repeat(32),
        params: { ...TERMS.USDC_ONLY, expensePayee: [forbidden] },
      };
      const p = action("USDC_ONLY", "EXPENSE", { pool: forbidden, mandateHash: m.hash });
      expect(reasons(evaluate("USDC_ONLY", p, { mandate: m })), forbidden).toContain("EXPENSE_DENIED");
    }
    // A snapshot position at the payee address also refuses paying it.
    const shadowed = snapshot("USDC_ONLY", { positions: [position("USDC_ONLY", POOL_A, 0), { ...position("USDC_ONLY", POOL_A, 0), pool: PAYEE, bTokens: 0n }] });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "EXPENSE"), { snapshot: shadowed }))).toEqual(["EXPENSE_DENIED"]);
  });

  it("denies pool not allowed and code hash mismatch; SUPPLY and WITHDRAW need their (pool, asset)", () => {
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { pool: POOL_B })))).toEqual(["POOL_NOT_ALLOWED"]);
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "WITHDRAW", { pool: POOL_B })))).toEqual(["POOL_NOT_ALLOWED"]);
    const badHash = snapshot("USDC_ONLY", { positions: [{ ...position("USDC_ONLY", POOL_A, 0), wasmHash: "99".repeat(32) }] });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY"), { snapshot: badHash }))).toEqual(["POOL_WASM_MISMATCH"]);
    const missing = snapshot("USDC_ONLY", { positions: [] });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "WITHDRAW"), { snapshot: missing }))).toEqual(["POOL_WASM_MISMATCH"]);
  });

  it("enforces authority action, budget and period limits on SUPPLY and EXPENSE, not WITHDRAW", () => {
    // WITHDRAW: only maxAction. Position is large enough for 1000*UNIT+1.
    const bigPosition = snapshot("USDC_ONLY", { positions: [position("USDC_ONLY", POOL_A, 0, { bTokens: 2_000n * UNIT, liquidity: 2_000n * UNIT })] });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "WITHDRAW", { amount: LIMIT.maxAction + 1n }), { snapshot: bigPosition }))).toEqual(["ACTION_LIMIT_EXCEEDED"]);
    // Withdraw ignores lifetime budget and period windows completely.
    const spentOut = snapshot("USDC_ONLY", {
      agentSpent: [LIMIT.agentBudget, 0n],
      agentWindow: [{ start: NOW, used: LIMIT.maxPeriodSpend }, { start: NOW, used: 0n }],
      expenseWindow: [{ start: NOW, used: LIMIT.expenseMaxPeriod }, { start: NOW, used: 0n }],
    });
    expect(evaluate("USDC_ONLY", action("USDC_ONLY", "WITHDRAW", { amount: 60n * UNIT, minEffect: 60n * UNIT }), { snapshot: spentOut }).verdict).toBe("ALLOW");
    // SUPPLY budget exceeded.
    const budget = snapshot("USDC_ONLY", { agentSpent: [LIMIT.agentBudget - 50n * UNIT, 0n] });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { amount: 60n * UNIT }), { snapshot: budget }))).toEqual(["BUDGET_EXCEEDED"]);
    // SUPPLY period exceeded, then reset after one period.
    const period = snapshot("USDC_ONLY", { agentWindow: [{ start: NOW, used: 450n * UNIT }, { start: NOW, used: 0n }] });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { amount: 60n * UNIT }), { snapshot: period }))).toEqual(["PERIOD_LIMIT_EXCEEDED"]);
    const reset = snapshot("USDC_ONLY", { agentWindow: [{ start: NOW - DAY, used: 500n * UNIT }, { start: NOW, used: 0n }] });
    expect(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { amount: 60n * UNIT, minEffect: 60n * UNIT }), { snapshot: reset }).verdict).toBe("ALLOW");
  });

  it("refuses SUPPLY with zero shares and EXPENSE with zero shares as insolvent", () => {
    const empty = snapshot("USDC_ONLY", { totalShares: 0n, lockedShares: 0n });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY"), { snapshot: empty }))).toEqual(["INSOLVENT"]);
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "EXPENSE"), { snapshot: empty }))).toEqual(["INSOLVENT"]);
  });

  it("refuses EXPENSE while any holder has not approved; unknown consent refuses", () => {
    const subset = snapshot("USDC_ONLY", { holders: [MEMBERS[0], MEMBERS[1]], approvedHolders: [MEMBERS[0]] });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "EXPENSE"), { snapshot: subset }))).toEqual(["HOLDER_UNAPPROVED"]);
    const unknown = snapshot("USDC_ONLY", { approvedHolders: null });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "EXPENSE"), { snapshot: unknown }))).toEqual(["HOLDER_UNAPPROVED"]);
    const missing = { ...snapshot("USDC_ONLY") } as Record<string, unknown>;
    delete missing.approvedHolders;
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "EXPENSE"), { snapshot: missing }))).toEqual(["HOLDER_UNAPPROVED"]);
    expect(holdersApproved(subset)).toBe(false);
    expect(holdersApproved(unknown)).toBe(false);
    expect(holdersApproved(snapshot("USDC_ONLY"))).toBe(true);
    expect(pricedDepositConsent(subset)).toBe("HOLDER_UNAPPROVED");
    expect(pricedDepositConsent(unknown)).toBe("HOLDER_UNAPPROVED");
    expect(pricedDepositConsent(snapshot("USDC_ONLY"))).toBe("OK");
    // Nothing else is blocked by an unapproved holder: supply and withdraw still work.
    expect(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY"), { snapshot: subset }).verdict).toBe("ALLOW");
    expect(evaluate("USDC_ONLY", action("USDC_ONLY", "WITHDRAW"), { snapshot: subset }).verdict).toBe("ALLOW");
    // A holder who approved but holds nothing is harmless; an extra holder missing from approved refuses.
    const extra = snapshot("USDC_ONLY", { holders: [...MEMBERS], approvedHolders: [MEMBERS[0], MEMBERS[1]] });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "EXPENSE"), { snapshot: extra }))).toEqual(["HOLDER_UNAPPROVED"]);
  });

  it("enforces expense per-operation and per-period caps and resets the window", () => {
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "EXPENSE", { amount: 51n * UNIT })))).toEqual(["EXPENSE_CAP"]);
    const period = snapshot("USDC_ONLY", { expenseWindow: [{ start: NOW, used: 70n * UNIT }, { start: NOW, used: 0n }] });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "EXPENSE", { amount: 40n * UNIT }), { snapshot: period }))).toEqual(["EXPENSE_CAP"]);
    const reset = snapshot("USDC_ONLY", { expenseWindow: [{ start: NOW - DAY, used: 100n * UNIT }, { start: NOW, used: 0n }] });
    expect(evaluate("USDC_ONLY", action("USDC_ONLY", "EXPENSE", { amount: 40n * UNIT }), { snapshot: reset }).verdict).toBe("ALLOW");
  });

  it("enforces available cash (never an earmark), position value, pool liquidity and minimum effect", () => {
    const lowCash = snapshot("USDC_ONLY", { free: [1_000n * UNIT, 0n], earmarked: [960n * UNIT, 0n] });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { amount: 50n * UNIT }), { snapshot: lowCash }))).toEqual(["INSUFFICIENT_LIQUIDITY"]);
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "EXPENSE", { amount: 45n * UNIT }), { snapshot: snapshot("USDC_ONLY", { free: [100n * UNIT, 0n], earmarked: [60n * UNIT, 0n] }) }))).toEqual(["INSUFFICIENT_LIQUIDITY"]);
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "WITHDRAW", { amount: 150n * UNIT })))).toEqual(["POSITION_INSUFFICIENT"]);
    const illiquid = snapshot("USDC_ONLY", { positions: [position("USDC_ONLY", POOL_A, 0, { liquidity: 50n * UNIT })] });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "WITHDRAW", { amount: 60n * UNIT }), { snapshot: illiquid }))).toEqual(["INSUFFICIENT_LIQUIDITY"]);
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { amount: 60n * UNIT, minEffect: 60n * UNIT + 1n })))).toEqual(["MIN_EFFECT_TOO_LOW"]);
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "WITHDRAW", { amount: 60n * UNIT, minEffect: 60n * UNIT + 1n })))).toEqual(["MIN_EFFECT_TOO_LOW"]);
    for (const minEffect of [0n, 60n * UNIT - 1n]) {
      expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "WITHDRAW", { amount: 60n * UNIT, minEffect })))).toEqual(["MIN_EFFECT_TOO_LOW"]);
    }
    // A rate so large that 1 atom buys no b-token gives zero gain and is refused.
    const hugeRate = snapshot("USDC_ONLY", { positions: [position("USDC_ONLY", POOL_A, 0, { rate: 2n * RATE_SCALE_FOR_TEST })] });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { amount: 1n }), { snapshot: hugeRate }))).toEqual(["MIN_EFFECT_TOO_LOW"]);
  });

  it("enforces the cash reserve after SUPPLY and EXPENSE and the exposure limit after SUPPLY", () => {
    const extraPosition = position("USDC_ONLY", POOL_B, 0, { bTokens: 300n * UNIT });
    const thin = snapshot("USDC_ONLY", { free: [60n * UNIT, 0n], positions: [position("USDC_ONLY", POOL_A, 0), extraPosition] });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { amount: 60n * UNIT }), { snapshot: thin }))).toEqual(["LIQUID_RESERVE"]);
    const thinExpense = snapshot("USDC_ONLY", { free: [20n * UNIT, 0n] });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "EXPENSE", { amount: 10n * UNIT }), { snapshot: thinExpense }))).toEqual(["LIQUID_RESERVE"]);
    // Lowering the pool's exposure share below 100/1100 (9.09%) refuses a 60-unit supply whose position becomes 160/1100.
    const tight = baseParams({ pools: [poolRule(POOL_A, 0, { maxExposureBps: 500 })] });
    const m = withParams(tight);
    const p = action("USDC_ONLY", "SUPPLY", { mandateHash: m.hash, amount: 60n * UNIT, minEffect: 60n * UNIT });
    expect(reasons(evaluate("USDC_ONLY", p, { mandate: m }))).toEqual(["EXPOSURE_LIMIT"]);
  });

  it("reports multiple reasons in the declared order; an oversized expense matches the documented order", () => {
    const plan = action("USDC_ONLY", "EXPENSE", { amount: 3_000n * UNIT });
    const result = reasons(evaluate("USDC_ONLY", plan));
    expect(result).toEqual(["ACTION_LIMIT_EXCEEDED", "BUDGET_EXCEEDED", "PERIOD_LIMIT_EXCEEDED", "EXPENSE_CAP", "INSUFFICIENT_LIQUIDITY"]);
    expect([...result].sort((a, b) => ASSET_DENY_REASONS.indexOf(a) - ASSET_DENY_REASONS.indexOf(b))).toEqual(result);
  });
});

const RATE_SCALE_FOR_TEST = 1_000_000_000_000n;

describe("asset kernel: per-asset only, no hidden price or recipient", () => {
  it("never adds assets or reads price terms: changing XLM state or price terms leaves a USDC decision unchanged", () => {
    const basePlan = action("MIXED", "SUPPLY", { asset: TOKEN[0], amount: 60n * UNIT, minEffect: 60n * UNIT });
    const baseDecision = evaluate("MIXED", basePlan);
    expect(baseDecision.verdict).toBe("ALLOW");
    // Break the XLM leg and XLM free cash; USDC must not change. Also change the price terms; still unchanged.
    const xlmBroken = snapshot("MIXED", {
      free: [1_000n * UNIT, 0n],
      positions: [
        position("MIXED", POOL_A, 0),
        { ...position("MIXED", POOL_A, 1), wasmHash: "99".repeat(32), bTokens: 0n, liquidity: 0n },
        position("MIXED", POOL_B, 0),
      ],
    });
    expect(evaluate("MIXED", basePlan, { snapshot: xlmBroken })).toEqual(baseDecision);
    const xlmTermsBroken: AssetMandateTermsView = {
      ...TERMS.MIXED,
      assets: [TERMS.MIXED.assets[0], { ...TERMS.MIXED.assets[1], maxAction: 0n, agentBudget: 0n, maxPeriodSpend: 0n, minLiquidBps: 0, expenseMaxOp: 0n, expenseMaxPeriod: 0n }],
      price: [{ ...TERMS.MIXED.price[0]!, haircutBps: 2_000, pricedDeposit: false }],
      pools: TERMS.MIXED.pools.filter((rule) => !(rule.pool === POOL_A && rule.asset === 1)),
    };
    const mBroken = withParams(xlmTermsBroken as AssetMandateParams);
    const planWithHash = { ...basePlan, mandateHash: mBroken.hash };
    expect(evaluate("MIXED", planWithHash, { mandate: mBroken })).toEqual(baseDecision);
    // An XLM action against that broken leg is denied, proving the leg really was broken.
    const xlmPlan = action("MIXED", "SUPPLY", { asset: TOKEN[1], pool: POOL_A, mandateHash: mBroken.hash, amount: 60n * UNIT });
    expect(reasons(evaluate("MIXED", xlmPlan, { mandate: mBroken, snapshot: xlmBroken }))).toContain("POOL_NOT_ALLOWED");
  });

  it("property: the decision for one asset is independent of every field of the other asset", () => {
    const usdcPlan = action("MIXED", "SUPPLY", { asset: TOKEN[0], amount: 60n * UNIT, minEffect: 60n * UNIT });
    const baseDecision = evaluate("MIXED", usdcPlan);
    const arbitrary = fc.record({
      xlmFree: fc.bigInt({ min: 0n, max: 10n ** 18n }),
      xlmEarmarked: fc.bigInt({ min: 0n, max: 10n ** 18n }),
      xlmBTokens: fc.bigInt({ min: 0n, max: 10n ** 18n }),
      xlmRate: fc.bigInt({ min: 1n, max: 10n ** 18n }),
      xlmMaxAction: fc.bigInt({ min: 0n, max: 10n ** 18n }),
      xlmMinLiquid: fc.integer({ min: 0, max: 10_000 }),
      priceHaircut: fc.integer({ min: 200, max: 2_000 }),
      priced: fc.boolean(),
    });
    fc.assert(fc.property(arbitrary, (v) => {
      const params: AssetMandateParams = {
        ...TERMS.MIXED,
        assets: [TERMS.MIXED.assets[0], {
          ...TERMS.MIXED.assets[1], maxAction: v.xlmMaxAction, minLiquidBps: v.xlmMinLiquid,
        }],
        price: [{ ...TERMS.MIXED.price[0]!, haircutBps: v.priceHaircut, pricedDeposit: v.priced }],
      };
      const m = withParams(params);
      const snap = snapshot("MIXED", {
        free: [1_000n * UNIT, v.xlmFree],
        earmarked: [0n, v.xlmEarmarked > v.xlmFree ? v.xlmFree : v.xlmEarmarked],
        positions: [
          position("MIXED", POOL_A, 0),
          { ...position("MIXED", POOL_A, 1), bTokens: v.xlmBTokens, rate: v.xlmRate },
          position("MIXED", POOL_B, 0),
        ],
        agentSpent: [0n, 0n],
      });
      const plan = { ...usdcPlan, mandateHash: m.hash };
      expect(evaluate("MIXED", plan, { mandate: m, snapshot: snap })).toEqual(baseDecision);
    }), { numRuns: 100 });
  });

  it("never lets the plan carry a recipient, price, cap or lease, and the fixed payee cannot be changed", () => {
    const base = action("USDC_ONLY", "EXPENSE", { pool: PAYEE, amount: 10n * UNIT });
    for (const extra of [{ recipient: contract(44) }, { payee: contract(44) }, { price: 1n }, { cap: 100n * UNIT }, { lease: 1n }, { parent: 1n }, { holder: AGENT }]) {
      expect(reasons(evaluate("USDC_ONLY", { ...base, ...extra }))).toEqual(["INVALID_ACTION"]);
    }
    expect(reasons(evaluate("USDC_ONLY", { ...base, pool: contract(44) }))).toEqual(["EXPENSE_DENIED"]);
    const wire = { ...base, amount: "100000000", minEffect: "0", deadline: base.deadline.toString() };
    expect(parseAssetAction(wire)).toEqual(base);
    for (const bad of [
      { ...wire, recipient: contract(44) }, { ...wire, price: "1" }, { ...wire, cap: "100" }, { ...wire, lease: "1" },
      { ...wire, amount: 100_000_000 }, { ...wire, amount: "-1" }, { ...wire, amount: "01" }, { ...wire, minEffect: 0 },
      { ...wire, action: "SWAP" }, { ...wire, asset: 2 }, { ...wire, asset: 0 }, { ...wire, asset: MEMBERS[0] }, { ...wire, schemaVersion: 2 }, { ...wire, vault: "not-an-address" },
    ]) {
      expect(() => parseAssetAction(bad)).toThrow("ACTION_INVALID");
    }
  });

  it("unknown fields in the decoded mandate view are refused by the kernel", () => {
    const paramsWithExtra = { ...TERMS.USDC_ONLY, extra: 1 } as unknown as AssetMandateTermsView;
    const m = { ...mandate("USDC_ONLY"), params: paramsWithExtra };
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY"), { mandate: m }))).toContain("INVALID_MANDATE");
  });
});

describe("asset kernel: the ticket names a token, and a group holds few positions", () => {
  it("maps the token contract to its asset and refuses anything else", () => {
    const good = action("USDC_ONLY", "SUPPLY", { minEffect: 0n });
    expect(good.asset).toBe(USDC);
    expect(evaluate("USDC_ONLY", good).verdict).toBe("ALLOW");
    expect(reasons(evaluate("USDC_ONLY", { ...good, asset: 0 }))).toEqual(["INVALID_ACTION"]);
    expect(reasons(evaluate("USDC_ONLY", { ...good, asset: contract(44) }))).toEqual(["ASSET_NOT_ALLOWED"]);
  });

  it("does not open a third position of one asset", () => {
    const third = snapshot("USDC_ONLY", {
      positions: [
        position("USDC_ONLY", POOL_A, 0, { bTokens: 0n }),
        position("USDC_ONLY", POOL_B, 0), position("USDC_ONLY", contract(22), 0),
      ],
    });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY"), { snapshot: third }))).toEqual(["TOO_MANY_POOLS"]);
    expect(evaluate("USDC_ONLY", action("USDC_ONLY", "WITHDRAW", { pool: POOL_A, amount: 1n }), {
      snapshot: snapshot("USDC_ONLY", { positions: [position("USDC_ONLY", POOL_A, 0), ...third.positions.slice(1)] }),
    }).verdict).toBe("ALLOW");
  });

  it("lets a withdrawal through however little cash there is", () => {
    const dry = snapshot("USDC_ONLY", { free: [0n, 0n] });
    expect(evaluate("USDC_ONLY", action("USDC_ONLY", "WITHDRAW", { amount: 1n }), { snapshot: dry }).verdict).toBe("ALLOW");
  });
});

describe("asset kernel property and attack tests", () => {
  it("property: arbitrary malformed plans, mandates and snapshots always deny and never throw", () => {
    const anything = fc.anything({ maxDepth: 3, withBigInt: true, withMap: false, withSet: false, withDate: false, withTypedArray: false });
    fc.assert(fc.property(anything, anything, anything, (plan, m, snap) => {
      const decision = evaluateAssetAction(plan, m, snap, NOW);
      expect(["ALLOW", "DENY"]).toContain(decision.verdict);
      if (decision.verdict === "DENY") {
        expect(decision.reasons.length).toBeGreaterThan(0);
        for (const r of decision.reasons) expect(ASSET_DENY_REASONS).toContain(r);
      }
    }), { numRuns: 200 });
  });

  it("property: pause, revocation and expiry always deny any otherwise valid action", () => {
    for (const mode of ["USDC_ONLY", "XLM_ONLY", "MIXED"] as const) {
      for (const kind of ["SUPPLY", "WITHDRAW", "EXPENSE"] as const) {
        const plan = action(mode, kind, {
          asset: TOKEN[mode === "XLM_ONLY" ? 1 : 0],
          pool: kind === "EXPENSE" ? PAYEE : POOL_A,
          amount: kind === "EXPENSE" ? 10n * UNIT : 60n * UNIT,
          deadline: TERMS[mode].expiresAt,
        });
        expect(evaluate(mode, plan).verdict).toBe("ALLOW");
        for (const over of [
          { mandate: mandate(mode, { paused: true }), reason: "PAUSED" },
          { mandate: mandate(mode, { agentRevoked: true }), reason: "AGENT_REVOKED" },
          { now: TERMS[mode].expiresAt, reason: "EXPIRED" },
          { now: TERMS[mode].agentExpiresAt, reason: "AGENT_EXPIRED" },
        ]) {
          const got = reasons(evaluate(mode, plan, over));
          if (over.reason === "EXPIRED") expect(got).toEqual(["EXPIRED", "AGENT_EXPIRED"]);
          else expect(got).toEqual([over.reason]);
        }
      }
    }
  });

  it("property: a valid expense is refused whenever consent is unknown or incomplete, and never charges a member", () => {
    fc.assert(fc.property(
      fc.option(fc.subarray([...MEMBERS]), { nil: null }),
      (approved) => {
        const snap = snapshot("USDC_ONLY", { holders: [...MEMBERS], approvedHolders: approved });
        const decision = evaluate("USDC_ONLY", action("USDC_ONLY", "EXPENSE", { amount: 10n * UNIT }), { snapshot: snap });
        const complete = approved !== null && MEMBERS.every((m) => approved.includes(m));
        if (complete) expect(decision.verdict).toBe("ALLOW");
        else expect(decision).toEqual({ verdict: "DENY", reasons: ["HOLDER_UNAPPROVED"] });
        // The decision never depends on or names a member wallet; only vault cash is ever paid.
        expect(JSON.stringify(decision, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).not.toContain(MEMBERS[0]!);
      },
    ), { numRuns: 100 });
  });

  it("property: withdrawing never needs budget or period room, only a live mandate and its position", () => {
    fc.assert(fc.property(
      fc.bigInt({ min: 0n, max: 200n * UNIT }),
      fc.bigInt({ min: 0n, max: LIMIT_TERMS.agentBudget }),
      fc.bigInt({ min: 0n, max: LIMIT_TERMS.maxPeriodSpend }),
      (usedSpent, spent, periodUsed) => {
        const snap = snapshot("USDC_ONLY", {
          agentSpent: [spent, 0n], agentWindow: [{ start: NOW, used: periodUsed }, { start: NOW, used: 0n }],
          positions: [position("USDC_ONLY", POOL_A, 0, { bTokens: 500n * UNIT, liquidity: 500n * UNIT })],
        });
        const plan = action("USDC_ONLY", "WITHDRAW", { amount: usedSpent + 1n });
        expect(evaluate("USDC_ONLY", plan, { snapshot: snap }).verdict).toBe("ALLOW");
      },
    ), { numRuns: 100 });
  });

  it("refuses a supply or expense whose amount exceeds the terms cap even with arbitrarily deep cash", () => {
    const rich = snapshot("USDC_ONLY", { free: [10n ** 24n, 0n] });
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "EXPENSE", { amount: TERMS.USDC_ONLY.assets[0].expenseMaxOp + 1n }), { snapshot: rich }))).toEqual(["EXPENSE_CAP"]);
    expect(reasons(evaluate("USDC_ONLY", action("USDC_ONLY", "SUPPLY", { amount: LIMIT.maxAction + 1n }), { snapshot: rich }))).toContain("ACTION_LIMIT_EXCEEDED");
  });
});
