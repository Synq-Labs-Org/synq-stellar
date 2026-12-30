import { newVault, type Feeds, type MixedTerms, type Mode, type Pool, type Terms, type World } from "../src/index.ts";

export const UNIT = 10_000_000n;
export const NOW = 1_700_000_000n;
export const HASH = "mandate-1";
/** USDC per XLM, scaled by 1e7. */
export type Rate = bigint;

/** Both sources fresh. `r` and `c` are USDC per XLM scaled by 1e7; USDC is 1 USD on both. */
export function feeds(r: Rate, c: Rate = r, now: bigint = NOW, ageR = 60n, ageC = 600n): Feeds {
  return {
    reflectorXlm: { price: r * 10n ** 7n, timestamp: now - ageR },
    reflectorUsdc: { price: 10n ** 14n, timestamp: now - ageR },
    chainlinkXlm: { price: c * 10n ** 11n, timestamp: now - ageC },
    chainlinkUsdc: { price: 10n ** 18n, timestamp: now - ageC },
  };
}

export function mixedTerms(over: Partial<MixedTerms> = {}): MixedTerms {
  const all = { bps: 1_000n, amount: 1_000_000n * UNIT };
  return {
    reflectorMaxAge: 600n, xlmMaxAge: 14_400n, usdcMaxAge: 90_000n, maxDivergenceBps: 200n, haircutBps: 200n,
    minRate: 1n, maxRate: 1_000_000_000_000n, pricedDeposit: true,
    caps: { op: all, member: all, period: all, lifeBps: 2_000n }, xlmMinBps: 0n, xlmMaxBps: 10_000n, ...over,
  };
}

export const MEMBERS = ["alice", "bob", "carol", "dave"] as const;

export function terms(mode: Mode, over: Partial<Terms> = {}): Terms {
  const asset = {
    minLiquidBps: 1_000n, expenseMaxOp: 5n * UNIT, expenseMaxPeriod: 20n * UNIT, maxAction: 1_000_000n * UNIT,
    agentBudget: 10_000_000n * UNIT, maxPeriodSpend: 1_000_000n * UNIT,
  };
  // A one-asset group's terms name only its own asset: zero limits and no rule for the other.
  const none = { minLiquidBps: 0n, expenseMaxOp: 0n, expenseMaxPeriod: 0n, maxAction: 0n, agentBudget: 0n, maxPeriodSpend: 0n };
  const own = (a: 0 | 1) => mode === "MIXED" || a === (mode === "USDC_ONLY" ? 0 : 1);
  const all: Terms = {
    hash: HASH, members: [...MEMBERS], expiresAt: NOW + 365n * 86_400n, agentExpiresAt: NOW + 180n * 86_400n, periodSecs: 86_400n, asset: [asset, asset],
    pools: ([["p", 0], ["p", 1], ["pu", 0], ["px", 1]] as const)
      .map(([id, a]) => ({ pool: id, asset: a, maxExposureBps: 8_000n })), mixed: mode === "MIXED" ? mixedTerms() : null, expensePayee: "payee", ...over,
  };
  return { ...all, asset: [own(0) ? all.asset[0] : none, own(1) ? all.asset[1] : none], pools: all.pools.filter((r) => own(r.asset)) };
}

export function pool(id: string, asset: 0 | 1): Pool {
  return { id, asset, bTokens: 0n, rate: 1_000_000_000_000n, liquidity: 10n ** 18n };
}

export function world(mode: Mode, opts: { terms?: Terms; pools?: Pool[]; allow?: boolean; price?: Rate } = {}): World {
  const pools = opts.pools ?? (mode === "MIXED" ? [pool("pu", 0), pool("px", 1)] : [pool("p", mode === "USDC_ONLY" ? 0 : 1)]);
  const rich = 1_000_000n * UNIT;
  return {
    vault: newVault(mode, opts.terms ?? terms(mode), pools, opts.allow ?? mode === "MIXED"),
    now: NOW,
    feeds: feeds(opts.price ?? 2_500_000n),
    blocked: new Set(),
    wallets: new Map(MEMBERS.map((m) => [m, [rich, rich]])),
  };
}
