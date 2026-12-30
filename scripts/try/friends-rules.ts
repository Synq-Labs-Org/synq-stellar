/**
 * What the test friends will and will not do (scripts/try/friends.ts). No side effects: every rule is decided from what
 * the server answered, and tested in tests/unit/try/friends.test.ts.
 */
import type { AssetTermsDto } from "../../packages/schemas/src/index.ts";

export const UNIT = 10_000_000n;
export const atoms = (units: number): bigint => BigInt(Math.round(units * 1e7));
export const units = (a: bigint | string): string => {
  const v = BigInt(a);
  const rest = (v % UNIT).toString().padStart(7, "0").replace(/0+$/, "");
  return `${v / UNIT}${rest ? `.${rest}` : ""}`;
};

/** The most test XLM this work may use, over every run. */
export const XLM_CEILING = 1000;

/** The most one payment request may be for, and the most all three pay in a UTC day, per asset. */
export const PAY_CAPS = { USDC: { each: atoms(5), day: atoms(15) }, XLM: { each: atoms(5), day: atoms(15) } } as const;
export type Coin = keyof typeof PAY_CAPS;

export interface Paid { day: string; USDC: string; XLM: string }
export const today = (now: number): string => new Date(now).toISOString().slice(0, 10);
export const paidToday = (paid: Paid | undefined, now: number): Paid => (paid?.day === today(now) ? paid : { day: today(now), USDC: "0", XLM: "0" });

/** `seen`: this request was already acted on, whatever became of it. */
export function payDecision(request: { asset: Coin | null; amountAtoms: string; fromOwner: boolean; open: boolean; seen: boolean }, paid: Paid | undefined, now: number):
"PAY" | "IGNORE" | "TOO_MUCH" | "DAY_FULL" | "OTHER_ASSET" {
  if (!request.fromOwner || !request.open || request.seen) return "IGNORE";
  if (!request.asset) return "OTHER_ASSET";
  const cap = PAY_CAPS[request.asset];
  const amount = BigInt(request.amountAtoms);
  if (amount <= 0n) return "IGNORE";
  if (amount > cap.each) return "TOO_MUCH";
  return BigInt(paidToday(paid, now)[request.asset]) + amount > cap.day ? "DAY_FULL" : "PAY";
}

/** The gift goes once: only to an owner who has an account and is Maya's contact, and never again once it is recorded. */
export function giftDue(owner: { hasAccount: boolean; isContact: boolean }, given: boolean): boolean {
  return owner.hasAccount && owner.isContact && !given;
}

export interface Safe {
  /** The agent the owner's app names. Rules naming another are not signed. */
  agent: string;
  /** The one lending pool rules may allow. */
  pool: string;
  now: number;
}

const MOST = { maxActionAtoms: atoms(100), maxPeriodSpendAtoms: atoms(200), agentBudgetAtoms: atoms(200) } as const;

/**
 * Why a friend whose account is `account` will not sign these rules, or null. Anything not on the list is refused: no
 * outside payee, no expenses, no priced deposits, only the known agent and pool, small agent limits.
 */
export function refusal(terms: AssetTermsDto, account: string, safe: Safe): string | null {
  if (terms.agent !== safe.agent) return "they name an agent I don't know";
  if (terms.expensePayee !== null) return "they pay expenses to an outside address";
  if (terms.price?.pricedDeposit) return "they switch on deposits at a price";
  if (!terms.members.some((m) => m.address === account)) return "they leave me out";
  if (terms.members.some((m) => m.userId === null)) return "they list an account I don't know";
  for (const coin of ["USDC", "XLM"] as const) {
    const limit = terms.limits[coin];
    if (BigInt(limit.expenseMaxOpAtoms) !== 0n || BigInt(limit.expenseMaxPeriodAtoms) !== 0n) return "they allow expenses";
    for (const key of Object.keys(MOST) as (keyof typeof MOST)[]) {
      if (BigInt(limit[key]) > MOST[key]) return `the agent's ${coin} limits are higher than I accept`;
    }
    if (BigInt(limit.maxActionAtoms) > 0n) {
      if (limit.minLiquidBps < 1000) return "less than a tenth would be kept ready to leave with";
    }
  }
  if (terms.pools.some((p) => p.pool !== safe.pool)) return "they use a lending pool I don't know";
  if (terms.pools.some((p) => p.maxExposureBps > 5000)) return "more than half could be lent out";
  if (terms.periodSeconds < 86_400) return "their spending period is under a day";
  if (Date.parse(terms.expiresAt) > safe.now + 367 * 86_400_000) return "they last longer than a year";
  return null;
}

/** What each friend puts into a group the owner made, by what it holds. */
export const SMALL_DEPOSIT: Record<"USDC_ONLY" | "XLM_ONLY" | "MIXED", { usdc: bigint; xlm: bigint }> = {
  USDC_ONLY: { usdc: atoms(2), xlm: 0n }, XLM_ONLY: { usdc: 0n, xlm: atoms(2) }, MIXED: { usdc: atoms(1), xlm: atoms(2) },
};
/** The most of the owner's own groups the friends put money into. */
export const MOST_OWNER_GROUPS = 4;
