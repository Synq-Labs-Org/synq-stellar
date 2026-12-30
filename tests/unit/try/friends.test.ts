import { describe, expect, it } from "vitest";
import { atoms, giftDue, paidToday, PAY_CAPS, payDecision, refusal, SMALL_DEPOSIT, units, type Paid, type Safe } from "../../../scripts/try/friends-rules.ts";
import type { AssetTermsDto } from "../../../packages/schemas/src/index.ts";

const ME = `C${"A".repeat(55)}`;
const AGENT = `G${"A".repeat(55)}`;
const POOL = `C${"B".repeat(55)}`;
const NOW = Date.parse("2026-12-25T00:00:00Z");
const safe: Safe = { agent: AGENT, pool: POOL, now: NOW };
const none = { maxActionAtoms: "0", maxPeriodSpendAtoms: "0", agentBudgetAtoms: "0", minLiquidBps: 0, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" };
const terms = (over: Partial<AssetTermsDto> = {}): AssetTermsDto => ({
  agent: AGENT, expensePayee: null, price: null, members: [{ address: ME, userId: "u", approved: false }], limits: { USDC: none, XLM: none }, pools: [],
  periodSeconds: 86_400, expiresAt: "2027-12-01T00:00:00Z", ...over,
} as AssetTermsDto);
const usdc = (over: Partial<typeof none>) => terms({ limits: { USDC: { ...none, ...over }, XLM: none } });

describe("rules a friend signs", () => {
  it("signs rules where the agent may do nothing, and small lending to the known pool", () => {
    expect(refusal(terms(), ME, safe)).toBeNull();
    const lending = { ...usdc({ maxActionAtoms: String(atoms(10)), maxPeriodSpendAtoms: String(atoms(20)), agentBudgetAtoms: String(atoms(20)), minLiquidBps: 2000 }),
      pools: [{ pool: POOL, asset: "USDC" as const, maxExposureBps: 5000, wasmHash: "0".repeat(64) }] };
    expect(refusal(lending, ME, safe)).toBeNull();
  });
  it.each([
    ["another agent", terms({ agent: `G${"C".repeat(55)}` })],
    ["an outside payee", terms({ expensePayee: ME })],
    ["priced deposits", terms({ price: { pricedDeposit: true } as AssetTermsDto["price"] })],
    ["leaving the friend out", terms({ members: [{ address: POOL, userId: "u", approved: false }] })],
    ["an unknown member", terms({ members: [{ address: ME, userId: "u", approved: false }, { address: POOL, userId: null, approved: false }] })],
    ["expenses", usdc({ expenseMaxOpAtoms: "1" })],
    ["a large agent limit", usdc({ maxActionAtoms: String(atoms(101)), minLiquidBps: 2000 })],
    ["a large agent budget", usdc({ agentBudgetAtoms: String(atoms(201)) })],
    ["nothing kept ready", usdc({ maxActionAtoms: "1", minLiquidBps: 0 })],
    ["an unknown pool", terms({ pools: [{ pool: ME, asset: "USDC", maxExposureBps: 100, wasmHash: "0".repeat(64) }] })],
    ["most of it lent", terms({ pools: [{ pool: POOL, asset: "USDC", maxExposureBps: 5001, wasmHash: "0".repeat(64) }] })],
    ["a short period", terms({ periodSeconds: 60 })],
    ["years of life", terms({ expiresAt: "2029-01-01T00:00:00Z" })],
  ])("refuses %s", (_name, bad) => {
    expect(refusal(bad, ME, safe)).toEqual(expect.any(String));
  });
});

describe("payment requests", () => {
  const ask = (amount: number, over: Partial<Parameters<typeof payDecision>[0]> = {}) => ({ asset: "USDC" as const, amountAtoms: String(atoms(amount)), fromOwner: true, open: true, seen: false, ...over });
  it("pays the owner's open request up to the cap, once", () => {
    expect(payDecision(ask(5), undefined, NOW)).toBe("PAY");
    expect(payDecision(ask(5.0000001), undefined, NOW)).toBe("TOO_MUCH");
    expect(payDecision(ask(1, { seen: true }), undefined, NOW)).toBe("IGNORE");
  });
  it("answers nobody else, and nothing that is not open", () => {
    expect(payDecision(ask(1, { fromOwner: false }), undefined, NOW)).toBe("IGNORE");
    expect(payDecision(ask(1, { open: false }), undefined, NOW)).toBe("IGNORE");
    expect(payDecision(ask(1, { asset: null }), undefined, NOW)).toBe("OTHER_ASSET");
    expect(payDecision(ask(0), undefined, NOW)).toBe("IGNORE");
  });
  it("stops at the day's total, per asset, and starts again the next day", () => {
    const paid: Paid = { day: "2026-12-25", USDC: String(PAY_CAPS.USDC.day - atoms(2)), XLM: "0" };
    expect(payDecision(ask(2), paid, NOW)).toBe("PAY");
    expect(payDecision(ask(3), paid, NOW)).toBe("DAY_FULL");
    expect(payDecision(ask(3, { asset: "XLM" }), paid, NOW)).toBe("PAY");
    expect(payDecision(ask(3), paid, NOW + 86_400_000)).toBe("PAY");
    expect(paidToday(paid, NOW + 86_400_000).USDC).toBe("0");
  });
});

describe("the gift and the small deposits", () => {
  it("gives once, only to a contact with an account", () => {
    expect(giftDue({ hasAccount: true, isContact: true }, false)).toBe(true);
    expect(giftDue({ hasAccount: true, isContact: true }, true)).toBe(false);
    expect(giftDue({ hasAccount: false, isContact: true }, false)).toBe(false);
    expect(giftDue({ hasAccount: true, isContact: false }, false)).toBe(false);
  });
  it("puts only what a group holds, in small amounts", () => {
    expect(SMALL_DEPOSIT.USDC_ONLY.xlm).toBe(0n);
    expect(SMALL_DEPOSIT.XLM_ONLY.usdc).toBe(0n);
    for (const d of Object.values(SMALL_DEPOSIT)) expect(d.usdc + d.xlm).toBeLessThanOrEqual(atoms(3));
    expect(units(atoms(1.5))).toBe("1.5");
  });
});
