// Reference model of the vault's accounting, written from bible chapters 16 and 17, CONTRACT_ABI.md and
// VENUES.md, not from the contract. Amounts are base-asset atoms. A rejected operation changes nothing.

export const BPS = 10_000n;
export const MIN_SHARES = 10_000n; // smallest first mint, and smallest min_shares of an intent
export const MAX_DEADLINE = 30n * 86_400n;
export const PRICE_SCALE = 1_000_000_000_000n; // the scale of the Rust venue fixture
export const EXIT_BUFFER_BPS = 10n;

/** A Blend position or a venue: receipt atoms priced at num / PRICE_SCALE base atoms. */
export interface Position { receipts: bigint; num: bigint; slipBps: bigint; liquidBps: bigint }
export interface Request { member: number; shares: bigint; minOut: bigint; deadline: bigint; earmark: bigint }
export interface Intent { member: number; maxAmount: bigint; minShares: bigint; expiresAt: bigint; used: boolean; version: number }

export interface Config {
  members: number;
  founders: number;
  positions: number;
  devBps: bigint;
  minFirstDeposit: bigint;
  minLiquidBps: bigint;
  maxExposureBps: bigint;
  maxDebt: bigint;
  repayMarginBps: bigint;
}

export type Fault =
  | "mint-rounds-up" | "payout-rounds-up" | "donation-in-nav" | "earmarks-ignored" | "expiry-not-cancellable"
  | "debt-not-subtracted" | "no-deviation-bound" | "no-first-mint-floor" | "locked-shares-reused";

export interface State {
  cfg: Config;
  faults: ReadonlySet<Fault>;
  now: bigint;
  paused: boolean;
  idle: bigint; // tracked cash
  donated: bigint; // unsolicited transfers, never part of NAV
  debt: bigint;
  totalShares: bigint;
  shares: bigint[];
  wallets: bigint[];
  market: bigint; // tokens held outside the vault and the members
  positions: Position[];
  requests: Map<number, Request>;
  nextRequest: number;
  intents: Intent[];
  version: number; // mandate version; only a new one can unpause
}

export type Op =
  | { op: "deposit"; member: number; amount: bigint; minShares: bigint }
  | { op: "register_intent"; member: number; maxAmount: bigint; minShares: bigint; ttl: bigint }
  | { op: "deposit_from"; intent: number; amount: bigint }
  | { op: "donate"; member: number; amount: bigint }
  | { op: "request_redeem"; member: number; shares: bigint; minOut: bigint; ttl: bigint }
  | { op: "cancel_redeem"; caller: number; id: number }
  | { op: "execute_redeem"; id: number }
  | { op: "release_excess"; id: number }
  | { op: "unwind_for_exit"; member: number; id: number; pos: number }
  | { op: "enter"; pos: number; amount: bigint }
  | { op: "exit"; pos: number; amount: bigint }
  | { op: "borrow"; amount: bigint }
  | { op: "repay"; amount: bigint }
  | { op: "price"; pos: number; bps: bigint } // market move: new price = old * bps / 10000
  | { op: "interest"; amount: bigint }
  | { op: "venue"; pos: number; slipBps: bigint; liquidBps: bigint } // how the venue fills and what it can pay
  | { op: "advance"; seconds: bigint }
  | { op: "pause"; paused: boolean };

export type Result = { ok: true; value: bigint } | { ok: false; error: string };

const min = (a: bigint, b: bigint) => (a < b ? a : b);
export const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

export function newState(cfg: Config, faults: Iterable<Fault> = []): State {
  return {
    cfg, faults: new Set(faults), now: 1_000_000n, paused: false, idle: 0n, donated: 0n, debt: 0n, totalShares: 0n,
    shares: Array<bigint>(cfg.members).fill(0n), wallets: Array<bigint>(cfg.members).fill(10n ** 15n), market: 0n,
    positions: Array.from({ length: cfg.positions }, () => ({ receipts: 0n, num: PRICE_SCALE, slipBps: 0n, liquidBps: BPS })),
    requests: new Map(), nextRequest: 1, intents: [], version: 1,
  };
}

export function clone(s: State): State {
  return {
    ...s, shares: [...s.shares], wallets: [...s.wallets], positions: s.positions.map((p) => ({ ...p })),
    requests: new Map([...s.requests].map(([k, r]) => [k, { ...r }])), intents: s.intents.map((i) => ({ ...i })),
  };
}

export const value = (p: Position, receipts: bigint) => (receipts * p.num) / PRICE_SCALE;

/** CONTRACT_ABI.md "Exit buffer": claim + ceil(claim * 10 / 10000). */
export const buffered = (amount: bigint) => amount + ceilDiv(amount * EXIT_BUFFER_BPS, BPS);

/** VENUES.md "Deposits while venue positions are open": only deposits count venues higher. */
export function mintNav(s: State): bigint {
  const venues = s.positions.reduce((sum, p) => sum + value(p, p.receipts), 0n);
  return nav(s) + (venues === 0n ? 0n : ceilDiv(venues * s.cfg.devBps, BPS));
}

export function nav(s: State): bigint {
  let total = s.idle + s.positions.reduce((sum, p) => sum + value(p, p.receipts), 0n);
  if (s.faults.has("donation-in-nav")) total += s.donated;
  if (!s.faults.has("debt-not-subtracted")) total -= s.debt;
  return total;
}

export const locked = (s: State, member: number) =>
  [...s.requests.values()].reduce((sum, r) => sum + (r.member === member ? r.shares : 0n), 0n);
export const earmarked = (s: State, except?: number) =>
  [...s.requests].reduce((sum, [id, r]) => sum + (id === except ? 0n : r.earmark), 0n);
export const claim = (s: State, shares: bigint) => (s.totalShares === 0n || nav(s) <= 0n ? 0n : (shares * nav(s)) / s.totalShares);
const pendingClaims = (s: State) => [...s.requests.values()].reduce((sum, r) => sum + claim(s, r.shares), 0n);

const ok = (amount = 0n): Result => ({ ok: true, value: amount });
const fail = (error: string): Result => ({ ok: false, error });

function mint(s: State, member: number, amount: bigint, minShares: bigint): Result {
  if (s.paused) return fail("Paused");
  if (amount <= 0n || minShares <= 0n) return fail("InvalidAmount");
  if (s.wallets[member]! < amount) return fail("Balance");
  const assets = nav(s);
  let minted: bigint;
  if (s.totalShares === 0n) {
    if (amount < s.cfg.minFirstDeposit) return fail("BelowMinimum");
    if (amount < MIN_SHARES && !s.faults.has("no-first-mint-floor")) return fail("BelowMinimum");
    minted = amount;
  } else {
    if (assets <= 0n) return fail("Insolvent");
    const product = amount * s.totalShares;
    const priced = mintNav(s);
    minted = s.faults.has("mint-rounds-up") ? ceilDiv(product, priced) : product / priced;
  }
  // CONTRACT_ABI.md `deposit`: at least max(min_shares, MIN_MINT), on every mint.
  const floorOff = s.totalShares === 0n && s.faults.has("no-first-mint-floor");
  if (minted <= 0n || minted < minShares || (minted < MIN_SHARES && !floorOff)) return fail("MinShares");
  s.wallets[member]! -= amount;
  s.idle += amount;
  s.totalShares += minted;
  s.shares[member]! += minted;
  return ok(minted);
}

/** Sells receipts from a position. Used by the agent's exit and by a member's unwind. */
function sell(s: State, index: number, target: bigint, liquidityLimited: boolean): Result {
  const p = s.positions[index]!;
  const worth = value(p, p.receipts);
  if (target <= 0n || worth <= 0n) return fail("InvalidAmount");
  const available = (p.receipts * p.liquidBps) / BPS;
  let sold = min(ceilDiv(target * p.receipts, worth), p.receipts);
  if (sold > available) {
    if (!liquidityLimited) return fail("Illiquid");
    sold = available;
  }
  if (sold <= 0n) return fail("Illiquid");
  const out = (value(p, sold) * (BPS - p.slipBps)) / BPS;
  if (!s.faults.has("no-deviation-bound") && out * BPS < value(p, sold) * (BPS - s.cfg.devBps)) return fail("Deviation");
  p.receipts -= sold;
  s.idle += out;
  s.market -= out;
  return ok(out);
}

function run(s: State, o: Op): Result {
  switch (o.op) {
    case "deposit":
      return mint(s, o.member, o.amount, o.minShares);
    case "register_intent": {
      if (s.paused) return fail("Paused");
      if (o.maxAmount <= 0n || o.minShares < MIN_SHARES || o.ttl <= 0n) return fail("InvalidAmount");
      s.intents.push({ member: o.member, maxAmount: o.maxAmount, minShares: o.minShares, expiresAt: s.now + o.ttl, used: false, version: s.version });
      return ok(BigInt(s.intents.length - 1));
    }
    case "deposit_from": {
      const intent = s.intents[o.intent];
      if (!intent) return fail("UnknownIntent");
      if (intent.used) return fail("IntentUsed");
      if (s.now > intent.expiresAt) return fail("Expired");
      if (o.amount > intent.maxAmount) return fail("InvalidAmount");
      // The intent is bound to a mandate hash (CONTRACT_ABI.md `register_intent`, `recover`).
      if (!s.paused && intent.version !== s.version) return fail("HashMismatch");
      const result = mint(s, intent.member, o.amount, intent.minShares);
      if (result.ok) intent.used = true;
      return result;
    }
    case "donate":
      if (o.amount <= 0n || s.wallets[o.member]! < o.amount) return fail("InvalidAmount");
      s.wallets[o.member]! -= o.amount;
      s.donated += o.amount;
      return ok();
    case "request_redeem": {
      const free = s.shares[o.member]! - (s.faults.has("locked-shares-reused") ? 0n : locked(s, o.member));
      if (o.shares <= 0n || o.minOut < 0n) return fail("InvalidAmount");
      if (o.shares > free) return fail("InsufficientShares");
      if (o.ttl <= 0n || o.ttl > MAX_DEADLINE) return fail("Deadline");
      const id = s.nextRequest++;
      s.requests.set(id, { member: o.member, shares: o.shares, minOut: o.minOut, deadline: s.now + o.ttl, earmark: 0n });
      return ok(BigInt(id));
    }
    case "cancel_redeem": {
      const r = s.requests.get(o.id);
      if (!r) return fail("UnknownRequest");
      const expired = s.now > r.deadline && !s.faults.has("expiry-not-cancellable");
      if (r.member !== o.caller && !expired) return fail("NotOwner");
      s.requests.delete(o.id);
      return ok();
    }
    case "execute_redeem": {
      const r = s.requests.get(o.id);
      if (!r) return fail("UnknownRequest");
      if (s.now > r.deadline) return fail("Expired");
      const assets = nav(s);
      if (assets < 0n) return fail("Insolvent");
      const product = r.shares * assets;
      const payout = s.faults.has("payout-rounds-up") ? ceilDiv(product, s.totalShares) : product / s.totalShares;
      if (payout < r.minOut) return fail("MinOut");
      const reserved = s.faults.has("earmarks-ignored") ? 0n : earmarked(s, o.id);
      if (payout > s.idle - reserved) return fail("InsufficientLiquidity");
      s.idle -= payout;
      s.wallets[r.member]! += payout;
      s.shares[r.member]! -= r.shares;
      s.totalShares -= r.shares;
      s.requests.delete(o.id);
      return ok(payout);
    }
    case "release_excess": {
      const r = s.requests.get(o.id);
      if (!r) return fail("UnknownRequest");
      const excess = r.earmark - buffered(claim(s, r.shares));
      if (excess <= 0n) return ok(0n);
      r.earmark -= excess;
      return ok(excess);
    }
    case "unwind_for_exit": {
      const r = s.requests.get(o.id);
      if (!r) return fail("UnknownRequest");
      if (r.member !== o.member) return fail("NotOwner");
      if (s.now > r.deadline) return fail("Expired");
      const due = claim(s, r.shares);
      const available = s.idle - earmarked(s, o.id);
      if (due - available <= 0n) return fail("NothingToUnwind");
      // ABI_NOTES.md "Venue unwind_for_exit amount": claim + buffer - free, sized up by 1/(1-dev) for the
      // sale; at most that amount is earmarked (CONTRACT_ABI.md "Strategy venues").
      const want = buffered(due) - available;
      const keep = BPS - s.cfg.devBps;
      const sold = sell(s, o.pos, keep === 0n ? 1n << 126n : ceilDiv(want * BPS, keep), true);
      if (!sold.ok) return sold;
      r.earmark += min(sold.value, want);
      return sold;
    }
    case "enter": {
      const p = s.positions[o.pos]!;
      if (s.paused) return fail("Paused");
      if (o.amount <= 0n || p.num <= 0n) return fail("InvalidAmount");
      if (o.amount > s.idle - earmarked(s)) return fail("InsufficientLiquidity"); // "ENTER spends unearmarked idle only"
      const receipts = p.num === 0n ? 0n : (((o.amount * PRICE_SCALE) / p.num) * (BPS - p.slipBps)) / BPS;
      const effect = value(p, receipts);
      if (receipts <= 0n) return fail("NoEffect");
      if (!s.faults.has("no-deviation-bound") && effect * BPS < o.amount * (BPS - s.cfg.devBps)) return fail("Deviation");
      p.receipts += receipts;
      s.idle -= o.amount;
      s.market += o.amount;
      const assets = nav(s);
      const need = ceilDiv((assets > 0n ? assets : 0n) * s.cfg.minLiquidBps, BPS) + pendingClaims(s);
      if (s.idle < need || s.idle < earmarked(s)) return fail("LiquidReserve");
      if (value(p, p.receipts) * BPS > assets * s.cfg.maxExposureBps) return fail("Exposure");
      return ok(receipts);
    }
    case "exit":
      return s.paused ? fail("Paused") : sell(s, o.pos, o.amount, false);
    case "borrow":
      if (s.cfg.founders !== 1) return fail("BorrowDenied");
      if (s.paused) return fail("Paused");
      if (o.amount <= 0n || s.debt + o.amount > s.cfg.maxDebt) return fail("DebtLimit");
      s.debt += o.amount;
      s.idle += o.amount;
      s.market -= o.amount;
      return ok(o.amount);
    case "repay": {
      // The ticket may exceed the debt by a small margin for interest; only what is owed leaves the vault.
      if (s.debt === 0n || o.amount <= 0n) return fail("InvalidAmount");
      if (o.amount * BPS > s.debt * (BPS + s.cfg.repayMarginBps)) return fail("RepayTooLarge");
      const paid = min(o.amount, s.debt);
      if (paid > s.idle - earmarked(s)) return fail("LiquidReserve");
      s.debt -= paid;
      s.idle -= paid;
      s.market += paid;
      return ok(paid);
    }
    case "price":
      s.positions[o.pos]!.num = (s.positions[o.pos]!.num * o.bps) / BPS;
      return ok();
    case "interest":
      if (s.debt === 0n) return fail("NoDebt");
      s.debt += o.amount;
      return ok();
    case "venue":
      s.positions[o.pos]!.slipBps = o.slipBps;
      s.positions[o.pos]!.liquidBps = o.liquidBps;
      return ok();
    case "advance":
      s.now += o.seconds;
      return ok();
    case "pause":
      if (s.paused && !o.paused) s.version += 1;
      s.paused = o.paused;
      return ok();
  }
}

/** Applies one operation atomically and returns the next state. */
export function apply(s: State, o: Op): { state: State; result: Result } {
  const next = clone(s);
  const result = run(next, o);
  return { state: result.ok ? next : s, result };
}
