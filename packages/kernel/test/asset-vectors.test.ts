/**
 * Shared decision vectors for the asset-vault kernel rules, written to packages/kernel/vectors/asset-actions.json
 * for the Rust contract tests. Regenerate with:
 *   UPDATE_VECTORS=1 pnpm exec vitest run packages/kernel/test/asset-vectors.test.ts
 * All data is synthetic LOCAL_UNIT fixture data; amounts are decimal strings.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { encodeAssetParams, type AssetMandateParams } from "../../mandate/src/index.ts";
import { contract, poolRule, toWire, bytes32 } from "../../mandate/test/asset-helpers.ts";
import {
  evaluateAssetAction, type AssetActionName, type AssetActionPlan, type AssetMandate, type AssetVaultSnapshot,
} from "../src/index.ts";
import {
  DAY, LIMIT, NOW, PAYEE, POOL_A, POOL_B, TERMS, TOKEN, UNIT, action, position, snapshot,
} from "./asset-fixtures.ts";

type Mode = "USDC_ONLY" | "XLM_ONLY" | "MIXED";
interface Setup {
  terms?: AssetMandateParams;
  mandate?: Partial<Pick<AssetMandate, "epoch" | "paused" | "agentRevoked">>;
  snapshot?: AssetVaultSnapshot;
  action?: Record<string, unknown>;
  now?: bigint;
  pendingRule?: boolean;
}

const FILE = new URL("../vectors/asset-actions.json", import.meta.url);

function makeCase(name: string, note: string, mode: Mode, kind: AssetActionName, setup: Setup = {}) {
  const terms = setup.terms ?? TERMS[mode];
  const encoded = encodeAssetParams(terms);
  const active: AssetMandate = {
    params: terms, hash: encoded.hash, epoch: 1, paused: false, agentRevoked: false, ...(setup.mandate ?? {}),
  };
  const snap = setup.snapshot ?? snapshot(mode);
  // Through `action`, so that a withdrawal signs the amount the case names unless the case says otherwise.
  const plan = action(mode, kind, { mandateHash: encoded.hash, ...(setup.action ?? {}) });
  const now = setup.now ?? NOW;
  const decision = evaluateAssetAction(plan, active, snap, now);
  return {
    name, note, ...(setup.pendingRule ? { pendingRule: true } : {}), mode, terms: toWire(terms), termsXdrHex: encoded.xdrHex,
    termsHash: encoded.hash,
    mandate: { epoch: active.epoch, paused: active.paused, agentRevoked: active.agentRevoked },
    snapshot: toWire(snap), action: toWire(plan), now: now.toString(), result: toWire(decision),
  };
}

const noPayeeTerms = (() => {
  const p = { ...TERMS.USDC_ONLY, expensePayee: [] };
  return p;
})();

const tightExposureTerms = (() => {
  const p = { ...TERMS.USDC_ONLY, pools: [poolRule(POOL_A, 0, { maxExposureBps: 500 })] };
  return p;
})();

const thinSnapshot = snapshot("USDC_ONLY", {
  free: [60n * UNIT, 0n],
  positions: [position("USDC_ONLY", POOL_A, 0), position("USDC_ONLY", POOL_B, 0, { bTokens: 300n * UNIT })],
});
const thinExpenseSnapshot = snapshot("USDC_ONLY", { free: [20n * UNIT, 0n] });
const bigPosition = snapshot("USDC_ONLY", { positions: [position("USDC_ONLY", POOL_A, 0, { bTokens: 2_000n * UNIT, liquidity: 2_000n * UNIT })] });
const spentOut = snapshot("USDC_ONLY", {
  agentSpent: [LIMIT.agentBudget, 0n],
  agentWindow: [{ start: NOW, used: LIMIT.maxPeriodSpend }, { start: NOW, used: 0n }],
  expenseWindow: [{ start: NOW, used: LIMIT.expenseMaxPeriod }, { start: NOW, used: 0n }],
});
const badHashSnapshot = snapshot("USDC_ONLY", { positions: [{ ...position("USDC_ONLY", POOL_A, 0), wasmHash: "99".repeat(32) }] });
const blockedPayeeSnapshot = snapshot("USDC_ONLY", {
  positions: [position("USDC_ONLY", POOL_A, 0), { ...position("USDC_ONLY", POOL_A, 0), pool: PAYEE, bTokens: 0n }],
});
// The vector file is plain JSON; this reviver restores every amount field and bigint array element.
const BIG_KEYS = new Set([
  "amount", "minEffect", "deadline", "bIndex", "free", "earmarked", "bTokens", "rate", "liquidity", "totalShares",
  "lockedShares", "agentSpent", "start", "used", "periodSecs", "maxAction", "maxPeriodSpend", "agentBudget",
  "expenseMaxOp", "expenseMaxPeriod", "agentExpiresAt", "approvalDeadline", "expiresAt", "reflectorMaxAge",
  "xlmMaxAge", "usdcMaxAge", "minRate", "maxRate", "now", "gain", "held", "position", "receipt", "paid",
]);
const revive = (json: string): unknown => JSON.parse(json, (key, value) => {
  if (typeof value === "string" && (BIG_KEYS.has(key) || key === "0" || key === "1") && /^-?(0|[1-9][0-9]*)$/.test(value)) {
    return BigInt(value);
  }
  return value;
});

const cases = [
  makeCase("allow-supply-usdc-only", "USDC SUPPLY, one position worth 100, gain 60, holdings 1100", "USDC_ONLY", "SUPPLY", { action: { amount: 60n * UNIT, minEffect: 60n * UNIT } }),
  makeCase("allow-withdraw-usdc-only", "USDC WITHDRAW 40 of a 100 position", "USDC_ONLY", "WITHDRAW", { action: { amount: 40n * UNIT, minEffect: 40n * UNIT } }),
  makeCase("allow-expense-usdc-only", "USDC EXPENSE 10 to the fixed payee", "USDC_ONLY", "EXPENSE", { action: { amount: 10n * UNIT } }),
  makeCase("allow-supply-xlm-only", "XLM SUPPLY, the same per-asset rule on asset 1", "XLM_ONLY", "SUPPLY", { action: { asset: TOKEN[1], amount: 60n * UNIT, minEffect: 60n * UNIT } }),
  makeCase("allow-withdraw-xlm-only", "XLM WITHDRAW 40", "XLM_ONLY", "WITHDRAW", { action: { asset: TOKEN[1], amount: 40n * UNIT, minEffect: 40n * UNIT } }),
  makeCase("allow-expense-xlm-only", "XLM EXPENSE 10", "XLM_ONLY", "EXPENSE", { action: { asset: TOKEN[1], amount: 10n * UNIT } }),
  makeCase("allow-supply-mixed-usdc", "MIXED USDC SUPPLY; two USDC positions give holdings 1200", "MIXED", "SUPPLY", { action: { asset: TOKEN[0], amount: 60n * UNIT, minEffect: 60n * UNIT } }),
  makeCase("allow-supply-mixed-xlm", "MIXED XLM SUPPLY on POOL_A/1; holdings 1100", "MIXED", "SUPPLY", { action: { asset: TOKEN[1], pool: POOL_A, amount: 60n * UNIT, minEffect: 60n * UNIT } }),
  makeCase("allow-withdraw-mixed-xlm", "MIXED XLM WITHDRAW of the whole POOL_A/1 leg (100)", "MIXED", "WITHDRAW", { action: { asset: TOKEN[1], pool: POOL_A, amount: 100n * UNIT, minEffect: 100n * UNIT } }),
  makeCase("allow-expense-mixed-usdc", "MIXED USDC EXPENSE 10; holdings 1200 before", "MIXED", "EXPENSE", { action: { asset: TOKEN[0], amount: 10n * UNIT } }),
  makeCase("allow-deadline-at-now", "A deadline equal to now is allowed", "USDC_ONLY", "SUPPLY", { action: { deadline: NOW } }),
  makeCase("allow-withdraw-ignores-budget-period", "WITHDRAW consumes neither budget nor period", "USDC_ONLY", "WITHDRAW", {
    snapshot: spentOut, action: { amount: 60n * UNIT, minEffect: 60n * UNIT },
  }),
  makeCase("allow-period-reset", "A window at least one period old resets before use", "USDC_ONLY", "SUPPLY", {
    snapshot: snapshot("USDC_ONLY", { agentWindow: [{ start: NOW - DAY, used: 500n * UNIT }, { start: NOW, used: 0n }] }),
    action: { amount: 60n * UNIT },
  }),
  makeCase("allow-expense-period-reset", "Expense window resets after one period", "USDC_ONLY", "EXPENSE", {
    snapshot: snapshot("USDC_ONLY", { expenseWindow: [{ start: NOW - DAY, used: 100n * UNIT }, { start: NOW, used: 0n }] }),
    action: { amount: 40n * UNIT },
  }),
  makeCase("allow-supply-with-unapproved-holder", "Only EXPENSE (and priced deposits) are blocked by unapproved holders", "USDC_ONLY", "SUPPLY", {
    snapshot: snapshot("USDC_ONLY", { holders: [TERMS.USDC_ONLY.members[0]!, TERMS.USDC_ONLY.members[1]!], approvedHolders: [TERMS.USDC_ONLY.members[0]!] }),
  }),
  makeCase("allow-supply-usdc-with-price-terms-changed", "Agent SUPPLY never reads or depends on the price terms", "MIXED", "SUPPLY", {
    terms: { ...TERMS.MIXED, price: [{ ...TERMS.MIXED.price[0]!, haircutBps: 2_000, pricedDeposit: false }] },
    action: { asset: TOKEN[0], amount: 60n * UNIT, minEffect: 60n * UNIT },
  }),
  makeCase("deny-paused", "Paused mandate denies every action", "USDC_ONLY", "SUPPLY", { mandate: { paused: true } }),
  makeCase("deny-agent-revoked", "Revoked agent denies", "USDC_ONLY", "WITHDRAW", { mandate: { agentRevoked: true } }),
  makeCase("deny-expired", "now at expiresAt is expired (agent still has time)", "USDC_ONLY", "SUPPLY", {
    terms: { ...TERMS.USDC_ONLY, expiresAt: NOW + 10n * DAY, agentExpiresAt: NOW + 20n * DAY },
    now: NOW + 10n * DAY, action: { deadline: NOW + 10n * DAY },
  }),
  makeCase("deny-agent-expired", "now at agentExpiresAt is expired", "USDC_ONLY", "EXPENSE", {
    now: TERMS.USDC_ONLY.agentExpiresAt, action: { deadline: TERMS.USDC_ONLY.expiresAt },
  }),
  makeCase("deny-network-mismatch", "Action network differs from the terms", "USDC_ONLY", "SUPPLY", { action: { networkId: bytes32(9) } }),
  makeCase("deny-vault-mismatch", "Action vault differs from the terms", "USDC_ONLY", "SUPPLY", { action: { vault: contract(98) } }),
  makeCase("deny-mode-mismatch", "Snapshot mode differs from the terms", "USDC_ONLY", "SUPPLY", { snapshot: snapshot("USDC_ONLY", { mode: "MIXED" }) }),
  makeCase("deny-mandate-hash-mismatch", "Action mandate hash differs", "USDC_ONLY", "SUPPLY", { action: { mandateHash: "11".repeat(32) } }),
  makeCase("deny-epoch-mismatch", "Action epoch differs", "USDC_ONLY", "SUPPLY", { action: { epoch: 2 } }),
  makeCase("deny-agent-mismatch", "Action agent differs from terms.agent", "USDC_ONLY", "SUPPLY", { action: { agent: contract(98) } }),
  makeCase("deny-action-not-allowed", "Unknown action name", "USDC_ONLY", "SUPPLY", { action: { action: "SWAP" } }),
  makeCase("deny-action-not-allowed-no-payee", "Terms without a payee have no EXPENSE action", "USDC_ONLY", "EXPENSE", { terms: noPayeeTerms }),
  makeCase("deny-asset-not-allowed", "USDC_ONLY refuses the XLM asset", "USDC_ONLY", "SUPPLY", { action: { asset: TOKEN[1] } }),
  makeCase("deny-asset-not-allowed-xlm", "XLM_ONLY refuses the USDC asset", "XLM_ONLY", "SUPPLY", { action: { asset: TOKEN[0] } }),
  makeCase("deny-deadline-passed", "One second past the deadline", "USDC_ONLY", "SUPPLY", { now: NOW + 3_601n }),
  makeCase("deny-nonce-used", "Nonce already consumed", "USDC_ONLY", "SUPPLY", {
    snapshot: snapshot("USDC_ONLY", { usedNonces: [action("USDC_ONLY").nonce] }),
  }),
  makeCase("deny-bad-amount-zero", "Zero amount", "USDC_ONLY", "SUPPLY", { action: { amount: 0n } }),
  makeCase("deny-bad-amount-negative", "Negative amount", "USDC_ONLY", "SUPPLY", { action: { amount: -1n } }),
  makeCase("deny-bad-amount-min-effect", "Negative minimum effect", "USDC_ONLY", "SUPPLY", { action: { minEffect: -1n } }),
  makeCase("deny-pool-not-allowed", "Pool not in the mandate for this asset", "USDC_ONLY", "SUPPLY", { action: { pool: POOL_B } }),
  makeCase("deny-pool-wasm-mismatch", "Observed pool code hash differs from the rule", "USDC_ONLY", "SUPPLY", { snapshot: badHashSnapshot }),
  makeCase("deny-expense-denied-wrong-target", "Expense target is not the fixed payee", "USDC_ONLY", "EXPENSE", { action: { pool: contract(55) } }),
  makeCase("deny-expense-denied-payee-in-pools", "A snapshot position at the payee address blocks the expense", "USDC_ONLY", "EXPENSE", { snapshot: blockedPayeeSnapshot }),
  makeCase("deny-action-limit-exceeded", "WITHDRAW above maxAction", "USDC_ONLY", "WITHDRAW", {
    snapshot: bigPosition, action: { amount: LIMIT.maxAction + 1n },
  }),
  makeCase("deny-budget-exceeded", "SUPPLY above the remaining agent budget", "USDC_ONLY", "SUPPLY", {
    snapshot: snapshot("USDC_ONLY", { agentSpent: [LIMIT.agentBudget - 50n * UNIT, 0n] }), action: { amount: 60n * UNIT },
  }),
  makeCase("deny-period-limit-exceeded", "SUPPLY above maxPeriodSpend in the current window", "USDC_ONLY", "SUPPLY", {
    snapshot: snapshot("USDC_ONLY", { agentWindow: [{ start: NOW, used: 450n * UNIT }, { start: NOW, used: 0n }] }), action: { amount: 60n * UNIT },
  }),
  makeCase("deny-insolvent-supply-zero-shares", "SUPPLY with zero shares is refused", "USDC_ONLY", "SUPPLY", {
    snapshot: snapshot("USDC_ONLY", { totalShares: 0n, lockedShares: 0n }),
  }),
  makeCase("deny-insolvent-expense-zero-shares", "EXPENSE with zero shares is refused", "USDC_ONLY", "EXPENSE", {
    snapshot: snapshot("USDC_ONLY", { totalShares: 0n, lockedShares: 0n }),
  }),
  makeCase("deny-holder-unapproved-subset", "EXPENSE refused while a holder has not approved the active terms", "USDC_ONLY", "EXPENSE", {
    snapshot: snapshot("USDC_ONLY", {
      holders: [TERMS.USDC_ONLY.members[0]!, TERMS.USDC_ONLY.members[1]!],
      approvedHolders: [TERMS.USDC_ONLY.members[0]!],
    }),
    pendingRule: true,
  }),
  makeCase("deny-holder-unapproved-unknown", "Unknown approved-holder set (null) refuses EXPENSE", "USDC_ONLY", "EXPENSE", {
    snapshot: snapshot("USDC_ONLY", { approvedHolders: null }), pendingRule: true,
  }),
  makeCase("deny-holder-unapproved-missing-field", "Missing approved-holder field is unknown and refuses EXPENSE", "USDC_ONLY", "EXPENSE", {
    snapshot: (() => {
      const s = { ...snapshot("USDC_ONLY") } as Record<string, unknown>;
      delete s.approvedHolders;
      return s as unknown as AssetVaultSnapshot;
    })(),
    pendingRule: true,
  }),
  makeCase("deny-expense-cap-op", "Expense above expenseMaxOp", "USDC_ONLY", "EXPENSE", { action: { amount: 51n * UNIT } }),
  makeCase("deny-expense-cap-period", "Expense above expenseMaxPeriod in the current window", "USDC_ONLY", "EXPENSE", {
    snapshot: snapshot("USDC_ONLY", { expenseWindow: [{ start: NOW, used: 70n * UNIT }, { start: NOW, used: 0n }] }),
    action: { amount: 40n * UNIT },
  }),
  makeCase("deny-insufficient-liquidity-supply", "Supply above free cash not earmarked for queued exits", "USDC_ONLY", "SUPPLY", {
    snapshot: snapshot("USDC_ONLY", { free: [1_000n * UNIT, 0n], earmarked: [960n * UNIT, 0n] }),
    action: { amount: 50n * UNIT },
  }),
  makeCase("deny-insufficient-liquidity-expense", "Expense above unearmarked cash", "USDC_ONLY", "EXPENSE", {
    snapshot: snapshot("USDC_ONLY", { free: [100n * UNIT, 0n], earmarked: [60n * UNIT, 0n] }),
    action: { amount: 45n * UNIT },
  }),
  makeCase("deny-position-insufficient", "Withdraw above the position value", "USDC_ONLY", "WITHDRAW", { action: { amount: 150n * UNIT } }),
  makeCase("deny-insufficient-liquidity-withdraw", "Pool cannot pay the requested receipt now", "USDC_ONLY", "WITHDRAW", {
    snapshot: snapshot("USDC_ONLY", { positions: [position("USDC_ONLY", POOL_A, 0, { liquidity: 50n * UNIT })] }),
    action: { amount: 60n * UNIT },
  }),
  makeCase("deny-min-effect-supply", "Supply gain below minEffect", "USDC_ONLY", "SUPPLY", { action: { amount: 60n * UNIT, minEffect: 60n * UNIT + 1n } }),
  makeCase("deny-min-effect-withdraw-zero", "An agent withdrawal that signs no minimum", "USDC_ONLY", "WITHDRAW", { action: { amount: 60n * UNIT, minEffect: 0n } }),
  makeCase("deny-min-effect-withdraw-short", "An agent withdrawal that signs one atom less than it takes", "USDC_ONLY", "WITHDRAW", { action: { amount: 60n * UNIT, minEffect: 60n * UNIT - 1n } }),
  makeCase("deny-min-effect-withdraw", "Withdraw receipt below minEffect", "USDC_ONLY", "WITHDRAW", { action: { amount: 60n * UNIT, minEffect: 60n * UNIT + 1n } }),
  makeCase("deny-liquid-reserve-supply", "Supply leaves less than required cash", "USDC_ONLY", "SUPPLY", {
    snapshot: thinSnapshot, action: { amount: 60n * UNIT },
  }),
  makeCase("deny-liquid-reserve-expense", "Expense leaves less than required cash", "USDC_ONLY", "EXPENSE", {
    snapshot: thinExpenseSnapshot, action: { amount: 10n * UNIT },
  }),
  makeCase("deny-exposure-limit", "Position after supply exceeds the pool rule's exposure share", "USDC_ONLY", "SUPPLY", {
    terms: tightExposureTerms, action: { amount: 60n * UNIT, minEffect: 60n * UNIT },
  }),
  makeCase("deny-oversized-expense-reason-order", "Oversized expense reports reasons in declared order", "USDC_ONLY", "EXPENSE", {
    action: { amount: 3_000n * UNIT },
  }),
  makeCase("deny-asset-not-a-token", "A contract that is neither of the two tokens", "USDC_ONLY", "SUPPLY", { action: { asset: contract(44) } }),
  makeCase("deny-asset-index", "An asset index in place of the token contract", "USDC_ONLY", "SUPPLY", { action: { asset: 0 } }),
  makeCase("deny-too-many-pools", "SUPPLY would open a third position of the asset", "USDC_ONLY", "SUPPLY", {
    snapshot: snapshot("USDC_ONLY", { positions: [
      position("USDC_ONLY", POOL_A, 0, { bTokens: 0n }), position("USDC_ONLY", POOL_B, 0), position("USDC_ONLY", contract(22), 0),
    ] }),
  }),
  makeCase("allow-withdraw-without-cash", "The liquid reserve never blocks a withdrawal", "USDC_ONLY", "WITHDRAW", {
    snapshot: snapshot("USDC_ONLY", { free: [0n, 0n] }), action: { amount: 60n * UNIT },
  }),
  makeCase("deny-extra-recipient-field", "A plan carrying a recipient/price/cap field is refused by default", "USDC_ONLY", "EXPENSE", {
    action: { recipient: contract(44) },
  }),
  makeCase("deny-extra-lease-field", "Child leases do not exist; an extra lease field is refused", "USDC_ONLY", "SUPPLY", {
    action: { lease: 1n },
  }),
];

const text = (): string => `${JSON.stringify({
  about: "Shared decision vectors for the asset-vault kernel (docs/ASSET_VAULT.md 3.6, 7.1–7.3). Amounts are decimal strings. Synthetic LOCAL_UNIT data, not chain evidence. result is the expected kernel verdict; ALLOW carries the expected effect.",
  cases,
}, null, 1)}\n`;

describe("asset kernel shared decision vectors", () => {
  it("has vectors for every action, mode and rule family", () => {
    const names = cases.map((c) => c.name);
    expect(names).toContain("allow-supply-usdc-only");
    expect(names).toContain("allow-withdraw-xlm-only");
    expect(names).toContain("allow-expense-mixed-usdc");
    expect(names).toContain("deny-holder-unapproved-subset");
    expect(names).toContain("deny-exposure-limit");
  });

  it("matches the checked-in vector file", () => {
    if (globalThis.process.env.UPDATE_VECTORS === "1") writeFileSync(FILE, text());
    expect(readFileSync(FILE, "utf8")).toBe(text());
  });

  it("every case replays from its own JSON: terms XDR/hash match and the decision matches", () => {
    const parsed = revive(text()) as { cases: {
      name: string; terms: AssetMandateParams; termsXdrHex: string; termsHash: string;
      mandate: { epoch: number; paused: boolean; agentRevoked: boolean };
      snapshot: AssetVaultSnapshot; action: AssetActionPlan; now: bigint; result: unknown;
    }[] };
    expect(parsed.cases.length).toBe(cases.length);
    for (const c of parsed.cases) {
      expect(encodeAssetParams(c.terms), c.name).toEqual({ xdrHex: c.termsXdrHex, hash: c.termsHash });
      const active: AssetMandate = { params: c.terms, hash: c.termsHash, ...c.mandate };
      expect(evaluateAssetAction(c.action, active, c.snapshot, c.now), c.name).toEqual(c.result);
    }
    // The pending design rule cases are marked in the file.
    expect(parsed.cases.filter((c) => (c as { pendingRule?: boolean }).pendingRule === true).length).toBeGreaterThanOrEqual(3);
  });
});
