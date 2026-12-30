/**
 * Executable model of `contracts/asset-vault` (docs/ASSET_VAULT.md). Every function takes a state, returns a new one
 * and the call's result, or throws `Refused` and changes nothing. Authorisation, leases and events are outside the
 * model. The pools are Blend-style supply positions: b tokens times a rate, and a limit on what can be paid now.
 * There is no single-asset payout and no swap: no exit reads a price.
 */
import { BPS, PPM, RATE_SCALE, Refused, ceilDiv, floorDiv, min, refuse } from "./math.ts";
import {
  MAX_CHAINLINK_USDC_AGE, MAX_CHAINLINK_XLM_AGE, MAX_DIVERGENCE_BPS, MAX_HAIRCUT_BPS, MAX_REFLECTOR_AGE, MIN_HAIRCUT_BPS,
  priceBand, type Band, type Feeds, type PriceTerms,
} from "./price.ts";

export const USDC = 0;
export const XLM = 1;
export type Asset = 0 | 1;
export type Pair = [bigint, bigint];
export type Mode = "USDC_ONLY" | "XLM_ONLY" | "MIXED";
export const ASSETS: readonly Asset[] = [USDC, XLM];

/** The fewest shares a deposit may mint. */
export const MIN_MINT = 10_000n;
export const MAX_HOLDERS = 16;
export const MAX_POOLS_PER_ASSET = 2;
export const MAX_REDEEM_SECS = 30n * 86_400n;
/** Priced deposits remembered at once; a further one waits for the oldest to leave the period. */
export const MAX_PRICED_ENTRIES = 16;
export const MAX_PRICED_PER_MEMBER = 2;
/** The least a priced deposit may bring, in USDC atoms at the top of the band. */
export const MIN_PRICED_VALUE = 100_000_000n;
/** The largest share of the group that priced deposits may take in one period, and over the life of one set of terms. */
export const MAX_PRICED_PERIOD_BPS = 1_000n;
export const MAX_PRICED_LIFE_BPS = 2_000n;
export const MIN_PERIOD_SECS = 86_400n;
/** What `unwindForExit` withdraws above what a claim lacks, as the present vault. */
export const EXIT_BUFFER_BPS = 10n;
/** How long `activate` waits for a holder who is in neither the proposed nor the active members. */
export const OUTSIDE_HOLDER_WAIT = 7n * 86_400n;
/** How long after the active terms began a holder outside them may be paid out. */
export const FORMER_PAYOUT_WAIT = 7n * 86_400n;

export interface AssetTerms {
  readonly minLiquidBps: bigint;
  readonly expenseMaxOp: bigint;
  readonly expenseMaxPeriod: bigint;
  /** The authority's lease limits, per asset. */
  readonly maxAction: bigint;
  readonly agentBudget: bigint;
  readonly maxPeriodSpend: bigint;
}

/** One cap: a share of NAV and an absolute amount in USDC atoms. Both hold. */
export interface Cap {
  readonly bps: bigint;
  readonly amount: bigint;
}

export interface PricedCaps {
  readonly op: Cap;
  readonly member: Cap;
  readonly period: Cap;
  /** Over the whole life of one set of terms. A share only. */
  readonly lifeBps: bigint;
}

export interface MixedTerms extends PriceTerms {
  /** The members' consent. The deployment has its own flag; both must be on. */
  readonly pricedDeposit: boolean;
  readonly caps: PricedCaps;
  /** Bounds on the XLM share of NAV, applied to priced deposits. */
  readonly xlmMinBps: bigint;
  readonly xlmMaxBps: bigint;
}

/** A mandate rule for one `(pool, asset)`. */
export interface PoolRule {
  readonly pool: string;
  readonly asset: Asset;
  readonly maxExposureBps: bigint;
}

export interface Terms {
  readonly hash: string;
  readonly members: readonly string[];
  readonly expiresAt: bigint;
  readonly agentExpiresAt: bigint;
  readonly periodSecs: bigint;
  readonly asset: readonly [AssetTerms, AssetTerms];
  /** Where the agent may lend. A position whose rule is gone stays, and is only left by exits. */
  readonly pools: readonly PoolRule[];
  readonly mixed: MixedTerms | null;
  readonly expensePayee: string | null;
}

/** One position, held or possible: a pool and one of its assets. The same pool id may appear once per asset. */
export interface Pool {
  readonly id: string;
  readonly asset: Asset;
  bTokens: bigint;
  rate: bigint;
  /** Underlying the pool can pay out right now, over everyone. */
  liquidity: bigint;
  /** Reading it traps, as a broken pool does. */
  unreadable?: boolean;
}

/** The exit leg of one pool position. */
export function poolLeg(id: string, asset: Asset): Leg {
  return `${id}/${asset}`;
}

export interface Window {
  start: bigint;
  used: bigint;
}

export interface PricedEntry {
  readonly at: bigint;
  readonly member: string;
  /** USDC atoms, the entering asset at the top of the band. */
  readonly value: bigint;
  /** `value` as parts per million of the holdings after it joined (`value + held`), rounded up. */
  readonly ppm: bigint;
}

export interface RequestArgs {
  readonly id: string;
  readonly shares: bigint;
  readonly minOut: Pair;
  readonly deadline: bigint;
}

export interface Request extends RequestArgs {
  readonly member: string;
  /** Cash held for this request alone. Void when `epoch` is behind the vault's. */
  earmark: Pair;
  epoch: Pair;
}

export interface Proposal {
  readonly terms: Terms;
  readonly proposedAt: bigint;
  readonly approvalDeadline: bigint;
  approvals: Set<string>;
}

export interface Intent {
  readonly id: string;
  readonly member: string;
  readonly receiver: string;
  readonly maxAmount: bigint;
  readonly minShares: bigint;
  readonly mandateHash: string;
  readonly expiresAt: bigint;
}

export interface Vault {
  readonly mode: Mode;
  /** The deployment's flag. A test build of a mixed group only. */
  readonly allowPricedDeposit: boolean;
  readonly minFirst: Pair;
  /** Booked balances. */
  free: Pair;
  /** The vault's real token balances. */
  balance: Pair;
  /** Sum of the live earmarks, per asset. Part of `free`. */
  earmarked: Pair;
  earmarkEpoch: Pair;
  totalShares: bigint;
  locked: bigint;
  shares: Map<string, bigint>;
  /** Keyed `member/id`. */
  requests: Map<string, Request>;
  pools: Pool[];
  usedOps: Set<string>;
  expenseWindow: [Window, Window];
  priced: PricedEntry[];
  /** Every priced deposit ever made here. Never reset. */
  pricedLifePpm: bigint;
  intents: Map<string, Intent>;
  /** The smallest arrival each intent accepts. */
  intentMin: Map<string, bigint>;
  proposal: Proposal | null;
  usedIntents: Set<string>;
  agentSpent: Pair;
  agentWindow: [Window, Window];
  terms: Terms;
  /** Who signed the active terms: the approvals the proposal had when it was activated. */
  approved: Set<string>;
  activatedAt: bigint;
  paused: boolean;
  agentRevoked: boolean;
}

export interface World {
  vault: Vault;
  now: bigint;
  feeds: Feeds;
  /** External token balances by holder: members, payers, the expense payee. */
  wallets: Map<string, Pair>;
  /** Holders the token refuses to pay: no account, no trustline, frozen. */
  blocked: Set<string>;
}

/** `FREE_*` gives up all cash of an asset; `RESERVED_*` takes a share of only the cash not held for queued exits. */
export type Leg = "FREE_USDC" | "FREE_XLM" | "RESERVED_USDC" | "RESERVED_XLM" | (string & {});
export interface Result<T> {
  readonly world: World;
  readonly out: T;
}

/** Names no payee may carry: the group's own contracts, the tokens and the agent. Pool ids are added. */
export const FORBIDDEN_PAYEES = ["vault", "mandate", "authority", "usdc", "xlm", "agent"];

export function checkTerms(mode: Mode, t: Terms, pools: readonly Pool[] = []): void {
  if ((mode === "MIXED") !== (t.mixed !== null) || t.periodSecs < MIN_PERIOD_SECS) refuse("BadParams");
  // The terms cannot name the mandate they are given to: the contract compares against its own address.
  const lentTo = [...pools.map((p) => p.id), ...t.pools.map((r) => r.pool)];
  if (t.expensePayee !== null && (FORBIDDEN_PAYEES.includes(t.expensePayee) || lentTo.includes(t.expensePayee))) {
    refuse("BadParams");
  }
  if (t.pools.some((r) => FORBIDDEN_PAYEES.includes(r.pool) || r.maxExposureBps <= 0n || r.maxExposureBps > BPS)) {
    refuse("BadParams");
  }
  const m = t.mixed;
  if (!m) return;
  if (m.haircutBps < MIN_HAIRCUT_BPS || m.haircutBps > MAX_HAIRCUT_BPS || m.maxDivergenceBps > MAX_DIVERGENCE_BPS
    || m.reflectorMaxAge > MAX_REFLECTOR_AGE || m.xlmMaxAge > MAX_CHAINLINK_XLM_AGE || m.usdcMaxAge > MAX_CHAINLINK_USDC_AGE
    || m.minRate <= 0n || m.minRate >= m.maxRate || m.xlmMinBps > m.xlmMaxBps || m.xlmMaxBps > BPS) refuse("BadParams");
  const { op, member, period, lifeBps } = m.caps;
  if (period.bps > MAX_PRICED_PERIOD_BPS || lifeBps > MAX_PRICED_LIFE_BPS || period.bps > lifeBps
    || op.bps > member.bps || member.bps > period.bps
    || op.amount > member.amount || member.amount > period.amount || op.bps < 0n || op.amount < 0n) refuse("BadParams");
}

export function newVault(
  mode: Mode, terms: Terms, pools: readonly Pool[] = [], allowPricedDeposit = false,
  minFirst: Pair = [10_000_000n, 10_000_000n],
): Vault {
  if (minFirst.some((m) => m < MIN_MINT)) refuse("BadAmount");
  for (const asset of ASSETS) {
    const mine = pools.filter((p) => p.asset === asset);
    if (mine.length > MAX_POOLS_PER_ASSET || (mine.length > 0 && !allows(mode, asset))) refuse("BadAsset");
  }
  if (allowPricedDeposit && mode !== "MIXED") refuse("BadParams");
  const ordered = pools.every((p, i) => {
    const q = pools[i - 1];
    return !q || q.id < p.id || (q.id === p.id && q.asset < p.asset);
  });
  if (!ordered) refuse("BadParams");
  checkTerms(mode, terms, pools);
  const windows = (): [Window, Window] => [{ start: 0n, used: 0n }, { start: 0n, used: 0n }];
  return {
    mode, allowPricedDeposit, minFirst, free: [0n, 0n], balance: [0n, 0n], earmarked: [0n, 0n],
    earmarkEpoch: [0n, 0n], totalShares: 0n, locked: 0n, shares: new Map(), requests: new Map(),
    pools: pools.map((p) => ({ ...p })), usedOps: new Set(), expenseWindow: windows(), priced: [], pricedLifePpm: 0n,
    intentMin: new Map(), proposal: null, intents: new Map(), usedIntents: new Set(), agentSpent: [0n, 0n], agentWindow: windows(), terms, approved: new Set(terms.members),
    activatedAt: 0n, paused: false,
    agentRevoked: false,
  };
}

export function allows(mode: Mode, asset: Asset): boolean {
  return mode === "MIXED" || (mode === "USDC_ONLY") === (asset === USDC);
}

/** Every look at a pool's rate or position goes through here. */
function read(p: Pool): Pool {
  if (p.unreadable) refuse("PoolUnreadable");
  return p;
}

export function positionValue(p: Pool): bigint {
  return floorDiv(read(p).bTokens, p.rate, RATE_SCALE);
}

/** Holdings of one asset: cash plus positions. `up` rounds positions up, as minting does. */
export function holdings(v: Vault, asset: Asset, up = false): bigint {
  let total = v.free[asset];
  for (const p of v.pools) {
    if (p.asset === asset) total += up ? ceilDiv(read(p).bTokens, p.rate, RATE_SCALE) : positionValue(p);
  }
  return total;
}

/**
 * The holdings that shares are priced on: worth nothing when they round down to nothing, so pool dust never makes an
 * asset count as held.
 */
function counted(v: Vault, asset: Asset): bigint {
  return holdings(v, asset) === 0n ? 0n : holdings(v, asset, true);
}

export function walletOf(w: World, who: string): Pair {
  return w.wallets.get(who) ?? [0n, 0n];
}

export function sharesOf(v: Vault, who: string): bigint {
  return v.shares.get(who) ?? 0n;
}

/** Writes off what the token no longer holds. Earmarks that the cash no longer covers are void. Reads no pool. */
function sync(v: Vault): void {
  for (const a of ASSETS) {
    v.free[a] = min(v.free[a], v.balance[a]);
    if (v.earmarked[a] > v.free[a]) {
      v.earmarked[a] = 0n;
      v.earmarkEpoch[a] += 1n;
    }
  }
}

/** Runs `change` on a copy, after `sync`. A refusal throws and the given world is untouched. */
function call<T>(world: World, change: (w: World) => T): Result<T> {
  const w = structuredClone(world) as World;
  sync(w.vault);
  const out = change(w);
  return { world: w, out };
}

/** What any state-changing call writes off first. */
export function synced(world: World): World {
  return call(world, () => undefined).world;
}

function move(w: World, asset: Asset, who: string, amount: bigint): void {
  const wallet = [...walletOf(w, who)] as Pair;
  if (wallet[asset] < amount) refuse("InsufficientFunds");
  wallet[asset] -= amount;
  w.wallets.set(who, wallet);
  w.vault.balance[asset] += amount;
  w.vault.free[asset] += amount;
}

function useOp(v: Vault, member: string, opId: string): void {
  const key = `${member}/${opId}`;
  if (v.usedOps.has(key)) refuse("OpUsed");
  v.usedOps.add(key);
}

function requireDepositor(w: World, member: string, mandateHash: string, deadline: bigint, opId: string): void {
  const v = w.vault;
  if (w.now > deadline) refuse("DeadlinePassed");
  useOp(v, member, opId);
  if (v.paused) refuse("Paused");
  if (w.now >= v.terms.expiresAt) refuse("Expired");
  if (v.terms.hash !== mandateHash) refuse("HashMismatch");
  if (!v.terms.members.includes(member)) refuse("NotMember");
  if (sharesOf(v, member) === 0n && v.shares.size >= MAX_HOLDERS) refuse("TooManyHolders");
}

function mint(v: Vault, member: string, shares: bigint, minShares: bigint): void {
  if (shares < MIN_MINT || shares < minShares) refuse("MinShares");
  v.totalShares += shares;
  v.shares.set(member, sharesOf(v, member) + shares);
}

function burn(v: Vault, member: string, shares: bigint): void {
  v.totalShares -= shares;
  const left = sharesOf(v, member) - shares;
  if (left === 0n) v.shares.delete(member);
  else v.shares.set(member, left);
}

function requireOpen(w: World): void {
  if (w.vault.paused) refuse("Paused");
  if (w.now >= w.vault.terms.expiresAt) refuse("Expired");
}

/** The XLM share of NAV may not end outside its bounds unless the operation moved it towards them. */
function requireWeight(m: MixedTerms, band: Band, before: Pair, after: Pair): void {
  const vx0 = ceilDiv(before[XLM], band.hi.num, band.hi.den);
  const vx1 = ceilDiv(after[XLM], band.hi.num, band.hi.den);
  const t0 = before[USDC] + vx0;
  const t1 = after[USDC] + vx1;
  if (t1 === 0n || t0 === 0n) return;
  if (vx1 * BPS > t1 * m.xlmMaxBps && vx1 * t0 > vx0 * t1) refuse("Weight");
  if (vx1 * BPS < t1 * m.xlmMinBps && vx1 * t0 < vx0 * t1) refuse("Weight");
}

/** Nobody's share pays an expense, or is diluted by a priced deposit, under terms they did not sign. */
function requireAllApproved(v: Vault): void {
  if ([...v.shares.keys()].some((holder) => !v.approved.has(holder))) refuse("HolderUnapproved");
}

/**
 * The caps over any span of `periodSecs`: entries older than that are dropped, the rest counted with this one. A share
 * of NAV is summed per entry against the holdings it joined, so splitting a deposit gains nothing. The life cap counts
 * every entry the vault has ever made, whatever terms were active.
 */
function countPriced(w: World, member: string, value: bigint, held: bigint): void {
  const v = w.vault;
  const caps = v.terms.mixed!.caps;
  if (value < MIN_PRICED_VALUE) refuse("PricedTooSmall");
  const ppm = ceilDiv(value, PPM, held + value);
  if (ppm > caps.op.bps * 100n || value > caps.op.amount) refuse("PricedCap");
  v.priced = v.priced.filter((e) => w.now - e.at < v.terms.periodSecs);
  if (v.priced.length >= MAX_PRICED_ENTRIES
    || v.priced.filter((e) => e.member === member).length >= MAX_PRICED_PER_MEMBER) refuse("PricedCap");
  v.priced.push({ at: w.now, member, value, ppm });
  for (const [cap, entries] of [[caps.member, v.priced.filter((e) => e.member === member)], [caps.period, v.priced]] as const) {
    if (entries.reduce((n, e) => n + e.ppm, 0n) > cap.bps * 100n) refuse("PricedCap");
    if (entries.reduce((n, e) => n + e.value, 0n) > cap.amount) refuse("PricedCap");
  }
  v.pricedLifePpm += ppm;
  if (v.pricedLifePpm > caps.lifeBps * 100n) refuse("PricedCap");
}

/**
 * What the approval screen shows: the most, in bps of their part, that members already in can lose to priced deposits
 * in one period and from now until the terms end, whatever the price does. `usedPpm` is the vault's life total. No
 * amount of money.
 */
export function lossBounds(t: Terms, now: bigint, usedPpm = 0n): { periodBps: bigint; lifeBps: bigint } {
  const m = t.mixed;
  if (!m?.pricedDeposit) return { periodBps: 0n, lifeBps: 0n };
  const periods = t.expiresAt > now ? (t.expiresAt - now + t.periodSecs - 1n) / t.periodSecs : 0n;
  const left = m.caps.lifeBps * 100n - usedPpm;
  const life = left > 0n ? (left + 99n) / 100n : 0n;
  const period = min(m.caps.period.bps, life);
  return { periodBps: period, lifeBps: min(life, periods * m.caps.period.bps) };
}

export interface DepositArgs {
  readonly payer: string;
  readonly member: string;
  readonly asset: Asset;
  readonly amount: bigint;
  readonly minShares: bigint;
  readonly mandateHash: string;
  readonly deadline: bigint;
  readonly opId: string;
  /** The member's signed consent to a priced deposit. False never prices. */
  readonly allowPriced: boolean;
}

export interface DepositQuote {
  readonly shares: bigint;
  readonly band: Band | null;
  /** For the caps; zero on a price-free deposit. */
  readonly value: bigint;
  readonly held: bigint;
}

/** Shares for `amount` of one asset now; the whole of `deposit` except authorisation, caps and the money. */
function quoteDeposit(w: World, asset: Asset, amount: bigint, allowPriced: boolean): DepositQuote {
  const v = w.vault;
  if (!allows(v.mode, asset)) refuse("BadAsset");
  if (amount <= 0n) refuse("BadAmount");
  const away: Asset = asset === USDC ? XLM : USDC;
  const mine = counted(v, asset);
  const other = counted(v, away);
  if (v.totalShares === 0n) {
    if (mine !== 0n || other !== 0n) refuse("Unreconciled");
    if (amount < v.minFirst[asset]) refuse("BadAmount");
    return { shares: amount, band: null, value: 0n, held: 0n };
  }
  if (other === 0n) {
    if (mine === 0n) refuse("Insolvent");
    return { shares: floorDiv(amount, v.totalShares, mine), band: null, value: 0n, held: mine };
  }
  const m = v.terms.mixed!;
  if (!v.allowPricedDeposit || !m.pricedDeposit) refuse("PricedDisabled");
  if (!allowPriced) refuse("PricedNotAllowed");
  const band = priceBand(w.feeds, m, w.now);
  const usdc = asset === USDC ? mine : other;
  const xlm = asset === USDC ? other : mine;
  // What is held is valued at the top of the band, what comes in at the bottom.
  const held = usdc + ceilDiv(xlm, band.hi.num, band.hi.den);
  const incoming = asset === USDC ? amount : floorDiv(amount, band.lo.num, band.lo.den);
  const value = asset === USDC ? amount : ceilDiv(amount, band.hi.num, band.hi.den);
  return { shares: floorDiv(incoming, v.totalShares, held), band, value, held };
}

/** What `deposit` with `allowPriced` would mint; `band` says whether it is priced. */
export function previewDeposit(world: World, asset: Asset, amount: bigint): DepositQuote {
  return call(world, (w) => quoteDeposit(w, asset, amount, true)).out;
}

export function deposit(world: World, a: DepositArgs): Result<bigint> {
  return call(world, (w) => {
    requireDepositor(w, a.member, a.mandateHash, a.deadline, a.opId);
    const before: Pair = [holdings(w.vault, USDC, true), holdings(w.vault, XLM, true)];
    const q = quoteDeposit(w, a.asset, a.amount, a.allowPriced);
    if (q.shares < MIN_MINT || q.shares < a.minShares) refuse("MinShares");
    // Before the money moves, so before any cap: as step 7 of the document orders it.
    if (q.band) requireAllApproved(w.vault);
    move(w, a.asset, a.payer, a.amount);
    if (q.band) {
      countPriced(w, a.member, q.value, q.held);
      requireWeight(w.vault.terms.mixed!, q.band, before, [holdings(w.vault, USDC, true), holdings(w.vault, XLM, true)]);
    }
    mint(w.vault, a.member, q.shares, a.minShares);
    return q.shares;
  });
}

export interface RatioArgs {
  readonly payer: string;
  readonly member: string;
  readonly maxIn: Pair;
  readonly minShares: bigint;
  readonly mandateHash: string;
  readonly deadline: bigint;
  readonly opId: string;
}

/**
 * Both assets, no price. With no shares yet, a MIXED group takes both maxima as they are and mints the USDC maximum in
 * shares. Otherwise both assets are taken in the vault's own ratio.
 */
function quoteRatio(v: Vault, maxIn: Pair): { shares: bigint; take: Pair } {
  if (maxIn[0] < 0n || maxIn[1] < 0n) refuse("BadAmount");
  const nav: Pair = [counted(v, USDC), counted(v, XLM)];
  if (v.totalShares === 0n) {
    if (v.mode !== "MIXED") refuse("UseSingleDeposit");
    if (nav[0] !== 0n || nav[1] !== 0n) refuse("Unreconciled");
    if (maxIn[0] < v.minFirst[0] || maxIn[1] < v.minFirst[1]) refuse("BadAmount");
    return { shares: maxIn[0], take: [maxIn[0], maxIn[1]] };
  }
  let shares: bigint | null = null;
  for (const a of ASSETS) {
    if (nav[a] === 0n) continue;
    const s = floorDiv(maxIn[a], v.totalShares, nav[a]);
    shares = shares === null ? s : min(shares, s);
  }
  if (shares === null) refuse("Insolvent");
  return { shares, take: [ceilDiv(shares, nav[0], v.totalShares), ceilDiv(shares, nav[1], v.totalShares)] };
}

export function previewDepositRatio(world: World, maxIn: Pair): { shares: bigint; take: Pair } {
  return call(world, (w) => quoteRatio(w.vault, maxIn)).out;
}

export function depositRatio(world: World, a: RatioArgs): Result<{ shares: bigint; take: Pair }> {
  return call(world, (w) => {
    requireDepositor(w, a.member, a.mandateHash, a.deadline, a.opId);
    const q = quoteRatio(w.vault, a.maxIn);
    for (const asset of ASSETS) if (q.take[asset] > 0n) move(w, asset, a.payer, q.take[asset]);
    mint(w.vault, a.member, q.shares, a.minShares);
    return q;
  });
}

/**
 * Asks a pool for `amount` of underlying, as Blend: burns b tokens rounded up, and a request for more than the
 * position burns all of it and pays what it was worth. Returns what arrived in free cash.
 */
function withdraw(v: Vault, p: Pool, amount: bigint): bigint {
  if (amount === 0n) return 0n;
  let burnt = ceilDiv(amount, RATE_SCALE, p.rate);
  let got = amount;
  if (burnt >= p.bTokens) {
    burnt = p.bTokens;
    got = min(amount, positionValue(p));
  }
  if (got > p.liquidity) refuse("InsufficientLiquidity");
  p.bTokens -= burnt;
  p.liquidity -= got;
  v.balance[p.asset] += got;
  v.free[p.asset] += got;
  return got;
}

function send(w: World, asset: Asset, who: string, amount: bigint): void {
  if (amount === 0n) return;
  const v = w.vault;
  if (amount > v.free[asset] || amount > v.balance[asset]) refuse("InsufficientLiquidity");
  if (w.blocked.has(who)) refuse("TransferFailed");
  v.free[asset] -= amount;
  v.balance[asset] -= amount;
  const wallet = [...walletOf(w, who)] as Pair;
  wallet[asset] += amount;
  w.wallets.set(who, wallet);
}

/** Cash of `asset` that no other request's earmark holds. */
function available(v: Vault, asset: Asset, own = 0n): bigint {
  const left = v.free[asset] - (v.earmarked[asset] - own);
  return left > 0n ? left : 0n;
}

interface Plan {
  readonly out: Pair;
  readonly withdrawals: ReadonlyArray<{ pool: Pool; ask: bigint; expect: bigint }>;
}

/**
 * The exit that reads no price and no mandate. Per asset: the proportional slice of cash and of every pool; if a pool
 * cannot pay its slice, or the cash slice is held for queued exits, the whole claim from cash when cash covers it;
 * otherwise the call fails and nothing is given up.
 */
function planInKind(v: Vault, shares: bigint, forfeit: readonly Leg[], cashFallback = true): Plan {
  const known = new Set<Leg>(["FREE_USDC", "FREE_XLM", "RESERVED_USDC", "RESERVED_XLM",
    ...v.pools.map((p) => poolLeg(p.id, p.asset))]);
  if (new Set(forfeit).size !== forfeit.length || forfeit.some((f) => !known.has(f))
    || (forfeit.includes("FREE_USDC") && forfeit.includes("RESERVED_USDC"))
    || (forfeit.includes("FREE_XLM") && forfeit.includes("RESERVED_XLM"))) refuse("BadLeg");
  const total = v.totalShares;
  const out: Pair = [0n, 0n];
  const withdrawals: { pool: Pool; ask: bigint; expect: bigint }[] = [];
  for (const a of ASSETS) {
    const noCash = forfeit.includes(a === USDC ? "FREE_USDC" : "FREE_XLM");
    const unreserved = forfeit.includes(a === USDC ? "RESERVED_USDC" : "RESERVED_XLM");
    const cash = v.free[a];
    const have = available(v, a);
    const cashSlice = noCash ? 0n : floorDiv(unreserved ? have : cash, shares, total);
    const pools = v.pools.filter((p) => p.asset === a && !forfeit.includes(poolLeg(p.id, a)));
    const slices = pools.map((pool) => {
      const expect = floorDiv(floorDiv(read(pool).bTokens, shares, total), pool.rate, RATE_SCALE);
      // The last shares ask for one atom more, so the pool burns the whole position.
      return { pool, expect, ask: shares === total && expect > 0n ? expect + 1n : expect };
    }).filter((s) => s.expect > 0n);
    if (cashSlice <= have && slices.every((s) => s.expect <= s.pool.liquidity)) {
      withdrawals.push(...slices);
      out[a] = slices.reduce((n, s) => n + s.expect, cashSlice);
    } else {
      if (!cashFallback) refuse("InsufficientLiquidity");
      const claim = floorDiv(cash + pools.reduce((n, p) => n + positionValue(p), 0n), shares, total);
      if (noCash || claim > have) refuse("InsufficientLiquidity");
      out[a] = claim;
    }
  }
  return { out, withdrawals };
}

/** Does what the plan says: withdraws, burns and pays `member`. */
function settle(w: World, member: string, shares: bigint, plan: Plan): Pair {
  const v = w.vault;
  for (const s of plan.withdrawals) {
    if (withdraw(v, s.pool, s.ask) !== s.expect) refuse("TransferMismatch");
  }
  burn(v, member, shares);
  for (const a of ASSETS) send(w, a, member, plan.out[a]);
  return plan.out;
}

function inKind(w: World, member: string, shares: bigint, minOut: Pair, forfeit: readonly Leg[]): Pair {
  const plan = planInKind(w.vault, shares, forfeit);
  const out = settle(w, member, shares, plan);
  // A refusal here undoes the call, so the order against `settle` changes nothing.
  if (out[0] < minOut[0] || out[1] < minOut[1]) refuse("MinOut");
  if (out[0] === 0n && out[1] === 0n) refuse("NothingToPay");
  return out;
}

/**
 * Any active member pays a former holder out, to that holder's own address, so that expenses can go on. All their
 * shares, the proportional slice of every leg or nothing: no cash in place of a pool, no forfeit, no minimum.
 */
export function payOutFormer(world: World, caller: string, holder: string): Result<Pair> {
  return call(world, (w) => {
    const v = w.vault;
    requireActiveMember(v, caller);
    const pending = v.proposal && w.now < v.proposal.approvalDeadline ? v.proposal.terms.members : [];
    if (v.terms.members.includes(holder) || pending.includes(holder)) refuse("NotFormerHolder");
    const shares = sharesOf(v, holder);
    if (shares === 0n) refuse("InsufficientShares");
    if (v.approved.has(holder)) refuse("HolderApproved");
    if (w.now < v.activatedAt + FORMER_PAYOUT_WAIT) refuse("PayoutTooSoon");
    if (lockedOf(v, holder) > 0n) refuse("HolderQueued");
    return settle(w, holder, shares, planInKind(v, shares, [], false));
  });
}

/** What `redeemInKind` with no forfeit pays when every pool can pay. */
export function previewRedeem(world: World, shares: bigint): Pair {
  return call(world, (w) => {
    const v = w.vault;
    if (shares <= 0n || shares > v.totalShares) refuse("InsufficientShares");
    const out: Pair = [0n, 0n];
    for (const a of ASSETS) out[a] = floorDiv(v.free[a], shares, v.totalShares);
    for (const p of v.pools) out[p.asset] += floorDiv(floorDiv(read(p).bTokens, shares, v.totalShares), p.rate, RATE_SCALE);
    return out;
  }).out;
}

export function lockedOf(v: Vault, member: string): bigint {
  let total = 0n;
  for (const r of v.requests.values()) if (r.member === member) total += r.shares;
  return total;
}

export function redeemInKind(
  world: World, member: string, shares: bigint, minOut: Pair, forfeit: readonly Leg[], opId: string,
): Result<Pair> {
  return call(world, (w) => {
    useOp(w.vault, member, opId);
    if (shares <= 0n) refuse("BadAmount");
    if (shares > sharesOf(w.vault, member) - lockedOf(w.vault, member)) refuse("InsufficientShares");
    return inKind(w, member, shares, minOut, forfeit);
  });
}

export function requestRedeem(world: World, member: string, r: RequestArgs): Result<void> {
  return call(world, (w) => {
    const v = w.vault;
    useOp(v, member, r.id);
    if (r.shares <= 0n || r.minOut[0] < 0n || r.minOut[1] < 0n) refuse("BadAmount");
    if (r.deadline < w.now) refuse("DeadlinePassed");
    if (r.deadline - w.now > MAX_REDEEM_SECS) refuse("DeadlineTooFar");
    if (r.shares > sharesOf(v, member) - lockedOf(v, member)) refuse("InsufficientShares");
    v.requests.set(`${member}/${r.id}`, { ...r, member, earmark: [0n, 0n], epoch: [...v.earmarkEpoch] as Pair });
    v.locked += r.shares;
  });
}

function loadRequest(v: Vault, member: string, id: string): Request {
  return v.requests.get(`${member}/${id}`) ?? refuse("NoRequest");
}

function ownEarmark(v: Vault, r: Request, a: Asset): bigint {
  return r.epoch[a] === v.earmarkEpoch[a] ? r.earmark[a] : 0n;
}

/** The request's share of everything of `asset` now, cash and pools. */
function claimOf(v: Vault, shares: bigint, a: Asset): bigint {
  return floorDiv(holdings(v, a), shares, v.totalShares);
}

function setEarmark(v: Vault, r: Request, a: Asset, amount: bigint): void {
  v.earmarked[a] += amount - ownEarmark(v, r, a);
  r.earmark[a] = amount;
  r.epoch[a] = v.earmarkEpoch[a];
}

function drop(v: Vault, r: Request): void {
  for (const a of ASSETS) setEarmark(v, r, a, 0n);
  v.requests.delete(`${r.member}/${r.id}`);
  v.locked -= r.shares;
}

/** Permissionless. Pays the stored member the whole claim from cash, when cash covers it for both assets. */
export function processRedemption(world: World, member: string, id: string): Result<Pair> {
  return call(world, (w) => {
    const v = w.vault;
    const r = loadRequest(v, member, id);
    if (w.now > r.deadline) refuse("DeadlinePassed");
    const out: Pair = [claimOf(v, r.shares, USDC), claimOf(v, r.shares, XLM)];
    if (out[0] === 0n && out[1] === 0n) refuse("NothingToPay");
    if (out[0] < r.minOut[0] || out[1] < r.minOut[1]) refuse("MinOut");
    for (const a of ASSETS) if (out[a] > available(v, a, ownEarmark(v, r, a))) refuse("InsufficientLiquidity");
    drop(v, r);
    burn(v, member, r.shares);
    for (const a of ASSETS) send(w, a, member, out[a]);
    return out;
  });
}

const buffered = (claim: bigint) => claim + ceilDiv(claim, EXIT_BUFFER_BPS, BPS);

/** Member only. Takes from `pool` at most what the claim lacks plus the buffer, and holds it for this request. */
export function unwindForExit(world: World, member: string, id: string, poolId: string, asset: Asset): Result<bigint> {
  return call(world, (w) => {
    const v = w.vault;
    const r = loadRequest(v, member, id);
    if (w.now > r.deadline) refuse("DeadlinePassed");
    const p = v.pools.find((x) => x.id === poolId && x.asset === asset && x.bTokens > 0n) ?? refuse("UnknownPool");
    const a = p.asset;
    const claim = claimOf(v, r.shares, a);
    const own = ownEarmark(v, r, a);
    const have = available(v, a, own);
    if (claim <= have) refuse("NothingToUnwind");
    const amount = min(min(buffered(claim) - have, positionValue(p)), p.liquidity);
    if (amount <= 0n) refuse("InsufficientLiquidity");
    const got = withdraw(v, p, amount);
    setEarmark(v, r, a, own + got);
    return got;
  });
}

/** Permissionless. Frees what a request's earmark holds above its claim plus buffer, after a loss. */
export function releaseExcess(world: World, member: string, id: string): Result<Pair> {
  return call(world, (w) => {
    const v = w.vault;
    const r = loadRequest(v, member, id);
    const freed: Pair = [0n, 0n];
    for (const a of ASSETS) {
      const keep = buffered(claimOf(v, r.shares, a));
      const own = ownEarmark(v, r, a);
      if (own > keep) {
        freed[a] = own - keep;
        setEarmark(v, r, a, keep);
      }
    }
    return freed;
  });
}

/** The member while the request is live; anyone once it has expired. */
export function cancelRedeem(world: World, caller: string, member: string, id: string): Result<void> {
  return call(world, (w) => {
    const r = loadRequest(w.vault, member, id);
    if (w.now <= r.deadline && caller !== member) refuse("NotOwner");
    drop(w.vault, r);
  });
}

/** A member of the active terms. No share or balance is needed, and a holder outside the terms has no say. */
function requireActiveMember(v: Vault, member: string): void {
  if (!v.terms.members.includes(member)) refuse("NotMember");
}

/** Whose approval a proposal can use: its members and whoever holds shares. */
function isVoter(v: Vault, p: Proposal, who: string): boolean {
  return p.terms.members.includes(who) || sharesOf(v, who) > 0n;
}

function stop(v: Vault, member: string): void {
  requireActiveMember(v, member);
  if (v.proposal && isVoter(v, v.proposal, member)) v.proposal = null;
}

export function pause(world: World, member: string): Result<void> {
  return call(world, (w) => {
    stop(w.vault, member);
    w.vault.paused = true;
  });
}

export function revokeAgent(world: World, member: string): Result<void> {
  return call(world, (w) => {
    stop(w.vault, member);
    w.vault.agentRevoked = true;
  });
}

export function propose(world: World, member: string, terms: Terms, approvalDeadline: bigint): Result<void> {
  return call(world, (w) => {
    const v = w.vault;
    requireActiveMember(v, member);
    checkTerms(v.mode, terms, v.pools);
    if (approvalDeadline <= w.now || terms.expiresAt <= w.now) refuse("BadParams");
    v.proposal = { terms, proposedAt: w.now, approvalDeadline, approvals: new Set() };
  });
}

function openProposal(w: World, hash: string): Proposal {
  const p = w.vault.proposal ?? refuse("NoProposal");
  if (p.terms.hash !== hash) refuse("HashMismatch");
  if (w.now >= p.approvalDeadline) refuse("DeadlinePassed");
  return p;
}

export function approve(world: World, member: string, hash: string): Result<void> {
  return call(world, (w) => {
    const p = openProposal(w, hash);
    if (!isVoter(w.vault, p, member)) refuse("NotVoter");
    if (p.approvals.has(member)) refuse("AlreadyApproved");
    p.approvals.add(member);
  });
}

/**
 * Permissionless. Every proposed member, and every active member who holds shares, must have approved. A holder in
 * neither group may be passed over once `OUTSIDE_HOLDER_WAIT` has gone by since the proposal.
 */
export function activate(world: World, hash: string): Result<void> {
  return call(world, (w) => {
    const v = w.vault;
    const p = openProposal(w, hash);
    if (p.terms.expiresAt <= w.now) refuse("DeadlinePassed");
    const has = (m: string) => p.approvals.has(m);
    if (!p.terms.members.every(has)) refuse("MissingApproval");
    if (v.terms.members.some((m) => sharesOf(v, m) > 0n && !has(m))) refuse("MissingApproval");
    const outside = [...v.shares.keys()].filter((m) => !p.terms.members.includes(m) && !v.terms.members.includes(m));
    if (!outside.every(has) && w.now < p.proposedAt + OUTSIDE_HOLDER_WAIT) refuse("HolderWait");
    v.terms = p.terms;
    v.approved = new Set(p.approvals);
    v.activatedAt = w.now;
    v.proposal = null;
    v.paused = false;
    v.agentRevoked = false;
  });
}

/** The authority's `consume`, then the vault's own look at the mandate. */
function requireAgent(w: World): void {
  requireOpen(w);
  if (w.vault.agentRevoked) refuse("AgentRevoked");
  if (w.now >= w.vault.terms.agentExpiresAt) refuse("Expired");
}

/** A fixed window that starts at the first use and restarts at the first use `period` or more after its start. */
function addToWindow(win: Window, now: bigint, period: bigint, amount: bigint): bigint {
  if (now - win.start >= period) {
    win.start = now;
    win.used = 0n;
  }
  win.used += amount;
  return win.used;
}

/** The lease limits. SUPPLY and EXPENSE spend budget and period; WITHDRAW is bounded per action only. */
function consume(w: World, asset: Asset, amount: bigint, spends: boolean): void {
  const v = w.vault;
  const t = v.terms.asset[asset];
  if (amount <= 0n || amount > t.maxAction) refuse("BadAmount");
  if (!spends) return;
  if (amount > t.agentBudget - v.agentSpent[asset]) refuse("OverBudget");
  if (addToWindow(v.agentWindow[asset], w.now, v.terms.periodSecs, amount) > t.maxPeriodSpend) refuse("PeriodCap");
  v.agentSpent[asset] += amount;
}

/** The agent leaves the reserve plus the queued claims' part of `asset` in cash. `leaving` is about to be paid out. */
function requireCash(w: World, asset: Asset, leaving = 0n): void {
  const v = w.vault;
  const nav = holdings(v, asset) - leaving;
  const need = ceilDiv(nav, v.terms.asset[asset].minLiquidBps, BPS)
    + (v.totalShares === 0n ? 0n : ceilDiv(nav, v.locked, v.totalShares));
  if (v.free[asset] - leaving < need) refuse("LiquidReserve");
}

function ruleFor(v: Vault, pool: string, asset: Asset): PoolRule {
  return v.terms.pools.find((r) => r.pool === pool && r.asset === asset) ?? refuse("UnknownPool");
}

export function agentSupply(world: World, poolId: string, asset: Asset, amount: bigint, minEffect = 0n): Result<bigint> {
  return call(world, (w) => {
    requireAgent(w);
    const v = w.vault;
    const rule = ruleFor(v, poolId, asset);
    const p = v.pools.find((x) => x.id === poolId && x.asset === asset) ?? refuse("UnknownPool");
    consume(w, p.asset, amount, true);
    // Nothing is lent for a group that has no shares: there is nobody to lend it for.
    if (v.totalShares === 0n) refuse("Insolvent");
    if (amount > available(v, p.asset)) refuse("InsufficientLiquidity");
    const before = positionValue(p);
    p.bTokens += floorDiv(amount, RATE_SCALE, p.rate);
    p.liquidity += amount;
    v.free[p.asset] -= amount;
    v.balance[p.asset] -= amount;
    // What the position gained, in the underlying: as the present vault.
    const gain = positionValue(p) - before;
    if (gain <= 0n || gain < minEffect) refuse("MinEffect");
    requireCash(w, p.asset);
    if (positionValue(p) > floorDiv(holdings(v, p.asset), rule.maxExposureBps, BPS)) refuse("Exposure");
    return gain;
  });
}

export function agentWithdraw(world: World, poolId: string, asset: Asset, amount: bigint, minEffect = amount): Result<bigint> {
  return call(world, (w) => {
    requireAgent(w);
    ruleFor(w.vault, poolId, asset);
    const p = w.vault.pools.find((x) => x.id === poolId && x.asset === asset) ?? refuse("UnknownPool");
    consume(w, p.asset, amount, false);
    if (amount > positionValue(p)) refuse("BadAmount");
    // An agent may never sign away part of what it takes out of a pool.
    if (minEffect < amount) refuse("MinEffect");
    const got = withdraw(w.vault, p, amount);
    if (got <= 0n || got < minEffect) refuse("MinEffect");
    return got;
  });
}

/**
 * Pays an expense to the mandate's payee inside the ticket: it is paid in full or nothing changes. Returns the amount.
 */
export function payExpense(world: World, asset: Asset, amount: bigint): Result<bigint> {
  return call(world, (w) => {
    requireAgent(w);
    const v = w.vault;
    // With no payee the lease has no EXPENSE action, so the authority refuses first.
    const payee = v.terms.expensePayee ?? refuse("ActionNotAllowed");
    consume(w, asset, amount, true);
    const t = v.terms.asset[asset];
    if (!allows(v.mode, asset)) refuse("BadAsset");
    if (v.totalShares === 0n) refuse("Insolvent");
    requireAllApproved(v);
    if (amount > t.expenseMaxOp) refuse("ExpenseCap");
    if (addToWindow(v.expenseWindow[asset], w.now, v.terms.periodSecs, amount) > t.expenseMaxPeriod) refuse("ExpenseCap");
    if (amount > available(v, asset)) refuse("InsufficientLiquidity");
    requireCash(w, asset, amount);
    send(w, asset, payee, amount);
    return amount;
  });
}

/**
 * The id of an intent commits to its member and receiver, so nobody else can take it. The contract hashes their XDR
 * with the nonce; the model joins the strings.
 */
export function intentId(member: string, receiver: string, nonce: string): string {
  return `${member}|${receiver}|${nonce}`;
}

function requireMandateMember(w: World, member: string, hash: string): void {
  requireOpen(w);
  if (w.vault.terms.hash !== hash) refuse("HashMismatch");
  if (!w.vault.terms.members.includes(member)) refuse("NotMember");
}

/** USDC_ONLY. The member signs. `minAmount` is the smallest arrival the intent accepts. */
export function registerIntent(world: World, intent: Intent, nonce: string, minAmount: bigint): Result<void> {
  return call(world, (w) => {
    const v = w.vault;
    if (v.mode !== "USDC_ONLY") refuse("BadAsset");
    requireMandateMember(w, intent.member, intent.mandateHash);
    if (intent.maxAmount <= 0n || intent.minShares < MIN_MINT || minAmount <= 0n || minAmount > intent.maxAmount) {
      refuse("BadAmount");
    }
    if (intent.expiresAt <= w.now) refuse("DeadlinePassed");
    if (intent.receiver === "vault" || intent.id !== intentId(intent.member, intent.receiver, nonce)) refuse("IntentMismatch");
    if (v.intents.has(intent.id)) refuse("IntentExists");
    if (quoteDeposit(w, USDC, minAmount, false).shares < intent.minShares) refuse("MinShares");
    v.intents.set(intent.id, { ...intent });
    v.intentMin.set(intent.id, minAmount);
  });
}

export function cancelIntent(world: World, member: string, id: string): Result<void> {
  return call(world, (w) => {
    const i = w.vault.intents.get(id) ?? refuse("NoIntent");
    if (i.member !== member) refuse("NotOwner");
    if (w.vault.usedIntents.has(id)) refuse("IntentUsed");
    w.vault.usedIntents.add(id);
  });
}

/** Everything `depositFrom` checks but the receiver's signature and balance. */
function intentShares(w: World, i: Intent, amount: bigint): bigint {
  const v = w.vault;
  if (v.usedIntents.has(i.id)) refuse("IntentUsed");
  if (amount <= 0n || amount > i.maxAmount) refuse("BadAmount");
  if (w.now >= i.expiresAt) refuse("DeadlinePassed");
  requireMandateMember(w, i.member, i.mandateHash);
  if (sharesOf(v, i.member) === 0n && v.shares.size >= MAX_HOLDERS) refuse("TooManyHolders");
  const q = quoteDeposit(w, USDC, amount, false);
  if (q.shares < MIN_MINT || q.shares < i.minShares) refuse("MinShares");
  return q.shares;
}

export function depositFrom(world: World, receiver: string, id: string, amount: bigint): Result<bigint> {
  return call(world, (w) => {
    const v = w.vault;
    if (v.mode !== "USDC_ONLY") refuse("BadAsset");
    const i = v.intents.get(id) ?? refuse("NoIntent");
    if (i.receiver !== receiver) refuse("IntentMismatch");
    const shares = intentShares(w, i, amount);
    v.usedIntents.add(id);
    move(w, USDC, receiver, amount);
    v.totalShares += shares;
    v.shares.set(i.member, sharesOf(v, i.member) + shares);
    return shares;
  });
}

/** False whenever `depositFrom` of the smallest arrival the intent accepts would fail now. */
export function intentLive(world: World, id: string): boolean {
  try {
    return call(world, (w) => {
      const i = w.vault.intents.get(id);
      if (w.vault.mode !== "USDC_ONLY" || !i) return false;
      intentShares(w, i, w.vault.intentMin.get(id)!);
      return true;
    }).out;
  } catch (e) {
    // A pool that cannot be read is one of the refusals.
    if (e instanceof Refused) return false;
    throw e;
  }
}
