/**
 * Rule checks for the agent's actions in the new asset vaults (docs/ASSET_VAULT.md 3.6, 7.1–7.3): SUPPLY, WITHDRAW
 * and EXPENSE, against the new asset-mandate terms and a per-asset vault snapshot. It is additive; the existing
 * kernel for present groups in types.ts/evaluate.ts is unchanged.
 *
 * All amounts are integer atoms per asset, never added across assets. No action reads a price, and the caller can
 * never pass a recipient, price, cap or lease: the fixed payee, limits and caps come only from the terms, and the
 * only agent is the account named in the terms. Refusal by default: malformed input, unknown fields, missing facts
 * and every unmet condition deny.
 */
import { I128_MAX, Refusal } from "@sync-stellar/domain";

export const ASSET_USDC = 0 as const;
export const ASSET_XLM = 1 as const;
export type AssetIndex = 0 | 1;
/** EURC_ONLY: a euro group. Its coin is in the first slot, the one the terms call `usdc`. */
export type AssetMode = "USDC_ONLY" | "XLM_ONLY" | "MIXED" | "EURC_ONLY";
export const ASSET_ACTION = { SUPPLY: 1, WITHDRAW: 2, EXPENSE: 512 } as const;
export type AssetActionName = keyof typeof ASSET_ACTION;

export const MAX_POOLS_PER_ASSET = 2;
export const RATE_SCALE = 1_000_000_000_000n; // 1e12
export const BPS = 10_000n;
const U32_MAX = 0xffffffff;
const U64_MAX = (1n << 64n) - 1n;
const HEX32 = /^[0-9a-f]{64}$/;
const ADDRESS = /^[GC][A-Z2-7]{55}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;

/** Structural mirror of the mandate package's AssetMandateParams (so decoded terms pass without a dependency). */
export interface AssetTermsView {
  readonly maxAction: bigint;
  readonly maxPeriodSpend: bigint;
  readonly agentBudget: bigint;
  readonly minLiquidBps: number;
  readonly expenseMaxOp: bigint;
  readonly expenseMaxPeriod: bigint;
}
export interface AssetPoolRuleView {
  readonly pool: string;
  readonly wasmHash: string;
  readonly asset: AssetIndex;
  readonly maxExposureBps: number;
}
export interface AssetCapView { readonly bps: number; readonly amount: bigint }
export interface AssetPriceTermsView {
  readonly reflectorMaxAge: bigint;
  readonly xlmMaxAge: bigint;
  readonly usdcMaxAge: bigint;
  readonly maxDivergenceBps: number;
  readonly haircutBps: number;
  readonly minRate: bigint;
  readonly maxRate: bigint;
  readonly pricedDeposit: boolean;
  readonly op: AssetCapView;
  readonly member: AssetCapView;
  readonly period: AssetCapView;
  readonly lifeBps: number;
  readonly xlmMinBps: number;
  readonly xlmMaxBps: number;
}
export interface AssetMandateTermsView {
  readonly schema: 1;
  readonly version: number;
  readonly groupId: string;
  readonly networkId: string;
  readonly vault: string;
  readonly authority: string;
  readonly mode: AssetMode;
  readonly usdc: string;
  readonly xlm: string;
  readonly members: readonly string[];
  readonly assets: readonly [AssetTermsView, AssetTermsView];
  readonly pools: readonly AssetPoolRuleView[];
  readonly price: readonly AssetPriceTermsView[];
  readonly expensePayee: readonly string[];
  readonly periodSecs: bigint;
  readonly agent: string;
  readonly agentExpiresAt: bigint;
  readonly approvalDeadline: bigint;
  readonly expiresAt: bigint;
  readonly termsHash: string;
}

/** The active mandate facts the kernel needs: terms, their hash, epoch, pause and agent revocation. */
export interface AssetMandate {
  readonly params: AssetMandateTermsView;
  readonly hash: string;
  readonly epoch: number;
  readonly paused: boolean;
  readonly agentRevoked: boolean;
}

export interface AssetWindow {
  readonly start: bigint;
  readonly used: bigint;
}

/** One pool position, keyed by `(pool, asset)`: one Blend pool holding both assets is two entries. */
export interface AssetPositionSnapshot {
  readonly pool: string;
  readonly asset: AssetIndex;
  readonly wasmHash: string;
  /** b-token balance of the vault's position. */
  readonly bTokens: bigint;
  /** b_rate scaled by 1e12. */
  readonly rate: bigint;
  /** Underlying the pool can pay out now. */
  readonly liquidity: bigint;
}

/**
 * A per-asset snapshot of the vault. `holders` are the addresses with shares > 0; `approvedHolders` is the set of
 * addresses that approved the active terms (`null` = unknown). Unknown consent means every EXPENSE is refused, and a
 * priced one-asset deposit is refused too (use `pricedDepositConsent`).
 */
export interface AssetVaultSnapshot {
  readonly networkId: string;
  readonly vault: string;
  readonly mode: AssetMode;
  /** Booked free cash per asset: [USDC, XLM]. */
  readonly free: readonly [bigint, bigint];
  /** Live exit earmarks per asset: [USDC, XLM]. */
  readonly earmarked: readonly [bigint, bigint];
  readonly positions: readonly AssetPositionSnapshot[];
  readonly totalShares: bigint;
  readonly lockedShares: bigint;
  readonly agentSpent: readonly [bigint, bigint];
  readonly agentWindow: readonly [AssetWindow, AssetWindow];
  readonly expenseWindow: readonly [AssetWindow, AssetWindow];
  readonly holders: readonly string[];
  readonly approvedHolders: readonly string[] | null;
  readonly usedNonces: readonly string[];
}

export interface AssetActionPlan {
  readonly schemaVersion: 1;
  readonly action: AssetActionName;
  readonly networkId: string;
  readonly vault: string;
  readonly mandateHash: string;
  readonly epoch: number;
  readonly agent: string;
  /** The token contract the ticket names: the terms' `usdc` or `xlm`. */
  readonly asset: string;
  /** Target pool for SUPPLY/WITHDRAW; for EXPENSE it must equal the fixed payee in the terms. */
  readonly pool: string;
  readonly amount: bigint;
  readonly minEffect: bigint;
  readonly nonce: string;
  readonly deadline: bigint;
}

export const ASSET_DENY_REASONS = [
  "INVALID_ACTION", "INVALID_MANDATE", "INVALID_SNAPSHOT",
  "NETWORK_MISMATCH", "VAULT_MISMATCH", "MODE_MISMATCH", "MANDATE_HASH_MISMATCH", "EPOCH_MISMATCH", "AGENT_MISMATCH",
  "PAUSED", "EXPIRED", "AGENT_REVOKED", "AGENT_EXPIRED",
  "ACTION_NOT_ALLOWED", "ASSET_NOT_ALLOWED", "DEADLINE_PASSED", "NONCE_USED", "BAD_AMOUNT",
  "POOL_NOT_ALLOWED", "POOL_WASM_MISMATCH", "TOO_MANY_POOLS", "EXPENSE_DENIED",
  "ACTION_LIMIT_EXCEEDED", "BUDGET_EXCEEDED", "PERIOD_LIMIT_EXCEEDED",
  "INSOLVENT", "HOLDER_UNAPPROVED", "EXPENSE_CAP",
  "INSUFFICIENT_LIQUIDITY", "POSITION_INSUFFICIENT", "MIN_EFFECT_TOO_LOW", "LIQUID_RESERVE", "EXPOSURE_LIMIT",
  "OVERFLOW",
] as const;
export type AssetDenyReason = (typeof ASSET_DENY_REASONS)[number];

export type AssetEffect =
  | { readonly action: "SUPPLY"; readonly asset: AssetIndex; readonly gain: bigint; readonly held: bigint; readonly position: bigint }
  | { readonly action: "WITHDRAW"; readonly asset: AssetIndex; readonly receipt: bigint; readonly position: bigint }
  | { readonly action: "EXPENSE"; readonly asset: AssetIndex; readonly paid: bigint; readonly held: bigint };

export type AssetDecision =
  | { readonly verdict: "ALLOW"; readonly effect: AssetEffect }
  | { readonly verdict: "DENY"; readonly reasons: readonly AssetDenyReason[] };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isBig = (v: unknown, min = 0n, max = I128_MAX): v is bigint =>
  typeof v === "bigint" && v >= min && v <= max;
const isU32 = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= U32_MAX;
const isHex32 = (v: unknown): v is string => typeof v === "string" && HEX32.test(v);
const isAddress = (v: unknown): v is string => typeof v === "string" && ADDRESS.test(v);
const isStringArray = (v: unknown, check: (x: unknown) => boolean): v is string[] =>
  Array.isArray(v) && v.every(check) && new Set(v).size === v.length;
const isContract = (v: unknown): v is string => isAddress(v) && v.startsWith("C");
const isMode = (v: unknown): v is AssetMode => v === "USDC_ONLY" || v === "XLM_ONLY" || v === "MIXED" || v === "EURC_ONLY";

export function allowsAsset(mode: AssetMode, asset: AssetIndex): boolean {
  return mode === "MIXED" || (mode === "XLM_ONLY" ? asset === ASSET_XLM : asset === ASSET_USDC);
}

// ---------------------------------------------------------------------------------------------------------------
// Boundary parsing.

const ACTION_KEYS = [
  "schemaVersion", "action", "networkId", "vault", "mandateHash", "epoch", "agent", "asset", "pool", "amount",
  "minEffect", "nonce", "deadline",
] as const;

/** Parses a JSON action plan; amounts/deadline are canonical decimal strings. Extra fields are refused. */
export function parseAssetAction(input: unknown): AssetActionPlan {
  if (!isObj(input)) throw new Refusal("ACTION_INVALID");
  for (const key of Object.keys(input)) if (!(ACTION_KEYS as readonly string[]).includes(key)) throw new Refusal("ACTION_INVALID", { field: key });
  for (const key of ACTION_KEYS) if (!(key in input)) throw new Refusal("ACTION_INVALID", { field: key });
  const readBig = (field: string, max: bigint): bigint => {
    const raw = input[field];
    if (typeof raw !== "string" || !DECIMAL.test(raw)) throw new Refusal("ACTION_INVALID", { field });
    const value = BigInt(raw);
    if (value > max) throw new Refusal("ACTION_INVALID", { field });
    return value;
  };
  const action = input.action;
  if (action !== "SUPPLY" && action !== "WITHDRAW" && action !== "EXPENSE") throw new Refusal("ACTION_INVALID", { field: "action" });
  if (input.schemaVersion !== 1) throw new Refusal("ACTION_INVALID", { field: "schemaVersion" });
  if (!isHex32(input.networkId)) throw new Refusal("ACTION_INVALID", { field: "networkId" });
  if (!isAddress(input.vault)) throw new Refusal("ACTION_INVALID", { field: "vault" });
  if (!isHex32(input.mandateHash)) throw new Refusal("ACTION_INVALID", { field: "mandateHash" });
  if (!isU32(input.epoch)) throw new Refusal("ACTION_INVALID", { field: "epoch" });
  if (!isAddress(input.agent)) throw new Refusal("ACTION_INVALID", { field: "agent" });
  if (!isContract(input.asset)) throw new Refusal("ACTION_INVALID", { field: "asset" });
  if (!isAddress(input.pool)) throw new Refusal("ACTION_INVALID", { field: "pool" });
  if (!isHex32(input.nonce)) throw new Refusal("ACTION_INVALID", { field: "nonce" });
  const plan: AssetActionPlan = {
    schemaVersion: 1, action, networkId: input.networkId, vault: input.vault, mandateHash: input.mandateHash,
    epoch: input.epoch, agent: input.agent, asset: input.asset, pool: input.pool,
    amount: readBig("amount", I128_MAX), minEffect: readBig("minEffect", I128_MAX), nonce: input.nonce,
    deadline: readBig("deadline", U64_MAX),
  };
  return Object.freeze(plan);
}

function actionShapeOk(value: unknown): value is AssetActionPlan {
  if (!isObj(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== ACTION_KEYS.length || keys.some((k) => !(ACTION_KEYS as readonly string[]).includes(k))) return false;
  return value.schemaVersion === 1 && typeof value.action === "string"
    && isHex32(value.networkId) && isAddress(value.vault) && isHex32(value.mandateHash) && isU32(value.epoch)
    && isAddress(value.agent) && isContract(value.asset) && isAddress(value.pool)
    && typeof value.amount === "bigint" && typeof value.minEffect === "bigint" && isHex32(value.nonce)
    && typeof value.deadline === "bigint";
}

function limitShapeOk(v: unknown): v is AssetTermsView {
  if (!isObj(v)) return false;
  const keys = ["maxAction", "maxPeriodSpend", "agentBudget", "minLiquidBps", "expenseMaxOp", "expenseMaxPeriod"];
  if (Object.keys(v).length !== keys.length || Object.keys(v).some((k) => !keys.includes(k))) return false;
  return isBig(v.maxAction) && isBig(v.maxPeriodSpend) && isBig(v.agentBudget) && isU32(v.minLiquidBps)
    && (v.minLiquidBps as number) <= 10_000 && isBig(v.expenseMaxOp) && isBig(v.expenseMaxPeriod);
}

const PARAM_FIELDS = [
  "schema", "version", "groupId", "networkId", "vault", "authority", "mode", "usdc", "xlm", "members", "assets",
  "pools", "price", "expensePayee", "periodSecs", "agent", "agentExpiresAt", "approvalDeadline", "expiresAt", "termsHash",
];

function mandateShapeOk(value: unknown): value is AssetMandateTermsView {
  if (!isObj(value)) return false;
  if (Object.keys(value).length !== PARAM_FIELDS.length || Object.keys(value).some((k) => !PARAM_FIELDS.includes(k))) return false;
  if (value.schema !== 1 || !isHex32(value.networkId) || !isAddress(value.vault) || !isAddress(value.authority) || !isMode(value.mode)) return false;
  if (!isAddress(value.usdc) || !isAddress(value.xlm) || !isStringArray(value.members, isAddress)) return false;
  if (!Array.isArray(value.assets) || value.assets.length !== 2 || !limitShapeOk(value.assets[0]) || !limitShapeOk(value.assets[1])) return false;
  if (!Array.isArray(value.pools)) return false;
  for (const pool of value.pools) {
    if (!isObj(pool)) return false;
    if (!isAddress(pool.pool) || !isHex32(pool.wasmHash) || (pool.asset !== 0 && pool.asset !== 1)
      || !isU32(pool.maxExposureBps) || (pool.maxExposureBps as number) === 0 || (pool.maxExposureBps as number) > 10_000) return false;
  }
  if (!Array.isArray(value.price) || !Array.isArray(value.expensePayee) || !value.expensePayee.every(isAddress)) return false;
  if (!isBig(value.periodSecs, 0n, U64_MAX) || !isAddress(value.agent) || !isBig(value.agentExpiresAt, 0n, U64_MAX)
    || !isBig(value.approvalDeadline, 0n, U64_MAX) || !isBig(value.expiresAt, 0n, U64_MAX) || !isHex32(value.termsHash)) return false;
  return true;
}

function mandateShape(mandate: unknown): mandate is AssetMandate {
  if (!isObj(mandate)) return false;
  return isHex32(mandate.hash) && isU32(mandate.epoch) && typeof mandate.paused === "boolean"
    && typeof mandate.agentRevoked === "boolean" && mandateShapeOk(mandate.params);
}

function windowOk(w: unknown): w is AssetWindow {
  return isObj(w) && isBig(w.start, 0n, U64_MAX) && isBig(w.used, 0n, I128_MAX);
}
function pairOk(pair: unknown, check: (v: unknown) => boolean): boolean {
  return Array.isArray(pair) && pair.length === 2 && check(pair[0]) && check(pair[1]);
}
function snapshotShapeOk(value: unknown): value is AssetVaultSnapshot {
  if (!isObj(value)) return false;
  if (!isHex32(value.networkId) || !isAddress(value.vault) || !isMode(value.mode)) return false;
  if (!pairOk(value.free, (v) => isBig(v)) || !pairOk(value.earmarked, (v) => isBig(v))) return false;
  const free = value.free as readonly [bigint, bigint];
  const earmarked = value.earmarked as readonly [bigint, bigint];
  if (earmarked[0] > free[0] || earmarked[1] > free[1]) return false;
  if (!isBig(value.totalShares) || !isBig(value.lockedShares) || value.lockedShares > value.totalShares) return false;
  if (!pairOk(value.agentSpent, (v) => isBig(v))) return false;
  if (!pairOk(value.agentWindow, windowOk) || !pairOk(value.expenseWindow, windowOk)) return false;
  if (!Array.isArray(value.positions)) return false;
  const keys = new Set<string>();
  for (const p of value.positions) {
    if (!isObj(p)) return false;
    if (!isAddress(p.pool) || (p.asset !== 0 && p.asset !== 1) || !isHex32(p.wasmHash)) return false;
    if (!isBig(p.bTokens) || typeof p.rate !== "bigint" || p.rate <= 0n || p.rate > I128_MAX || !isBig(p.liquidity)) return false;
    const key = `${p.pool}/${p.asset}`;
    if (keys.has(key)) return false;
    keys.add(key);
  }
  if (!isStringArray(value.holders, isAddress)) return false;
  if (value.approvedHolders !== null && value.approvedHolders !== undefined
    && !isStringArray(value.approvedHolders, isAddress)) return false;
  if (!isStringArray(value.usedNonces, isHex32)) return false;
  return true;
}

// ---------------------------------------------------------------------------------------------------------------
// Holder consent: the single place for the rule of docs/ASSET_VAULT.md 3.6, 3.10 and 7.1.
//
// An EXPENSE is refused while any address with shares is not in the approved set of the active terms; a priced
// one-asset deposit is refused under the same condition. The snapshot carries the fact (holders, approvedHolders);
// unknown consent (null, missing, or malformed) refuses. This is the one implementation both callers use.

/** True only when the snapshot says who holds shares and every holder approved the active terms. Unknown = false. */
export function holdersApproved(snapshot: AssetVaultSnapshot): boolean {
  if (!isObj(snapshot)) return false;
  const holders = (snapshot as { holders?: unknown }).holders;
  const approved = (snapshot as { approvedHolders?: unknown }).approvedHolders;
  if (!Array.isArray(holders) || !holders.every((h) => typeof h === "string")) return false;
  if (!Array.isArray(approved) || !approved.every((a) => typeof a === "string")) return false;
  const set = new Set(approved as string[]);
  return (holders as string[]).every((holder) => set.has(holder));
}

/** For the priced one-asset deposit path: same consent rule, same single implementation. Unknown refuses. */
export function pricedDepositConsent(snapshot: AssetVaultSnapshot): "OK" | "HOLDER_UNAPPROVED" {
  return holdersApproved(snapshot) ? "OK" : "HOLDER_UNAPPROVED";
}

// ---------------------------------------------------------------------------------------------------------------
// Per-asset arithmetic.

const ceilDiv = (a: bigint, b: bigint, d: bigint): bigint => (a * b + d - 1n) / d;
const floorDiv = (a: bigint, b: bigint, d: bigint): bigint => (a * b) / d;
const positionValue = (p: AssetPositionSnapshot): bigint => floorDiv(p.bTokens, p.rate, RATE_SCALE);

function windowUse(window: AssetWindow, now: bigint, periodSecs: bigint, amount: bigint): bigint {
  const used = now >= window.start && now - window.start >= periodSecs ? 0n : window.used;
  return used + amount;
}
function available(snapshot: AssetVaultSnapshot, asset: AssetIndex): bigint {
  const left = snapshot.free[asset] - snapshot.earmarked[asset];
  return left > 0n ? left : 0n;
}
function holdingsFloor(snapshot: AssetVaultSnapshot, asset: AssetIndex, overridePool?: string, overrideBTokens?: bigint): bigint {
  let total = snapshot.free[asset];
  for (const p of snapshot.positions) {
    if (p.asset !== asset) continue;
    const b = overridePool !== undefined && p.pool === overridePool ? overrideBTokens! : p.bTokens;
    total += floorDiv(b, p.rate, RATE_SCALE);
  }
  return total;
}
function requiredCash(heldAfter: bigint, snapshot: AssetVaultSnapshot, minLiquidBps: number): bigint | null {
  if (heldAfter < 0n) return null;
  const liquid = ceilDiv(heldAfter, BigInt(minLiquidBps), BPS);
  const queued = snapshot.totalShares === 0n ? 0n : ceilDiv(heldAfter, snapshot.lockedShares, snapshot.totalShares);
  return liquid + queued;
}
function forbiddenPayee(terms: AssetMandateTermsView, snapshot: AssetVaultSnapshot, payee: string): boolean {
  if ([terms.vault, terms.authority, terms.usdc, terms.xlm, terms.agent].includes(payee)) return true;
  if (terms.pools.some((rule) => rule.pool === payee)) return true;
  if (snapshot.positions.some((position) => position.pool === payee)) return true;
  return false;
}

/**
 * Checks one agent action against the decoded asset terms and the snapshot. Never throws: malformed input denies.
 * Reasons are reported in `ASSET_DENY_REASONS` order. No field lets the caller choose a recipient, price or cap.
 */
export function evaluateAssetAction(
  plan: unknown, mandate: unknown, snapshot: unknown, now: bigint,
): AssetDecision {
  const reasons = new Set<AssetDenyReason>();
  const deny = (reason: AssetDenyReason): void => { reasons.add(reason); };
  const finish = (effect?: AssetEffect): AssetDecision => {
    if (effect === undefined && reasons.size === 0) reasons.add("ACTION_NOT_ALLOWED");
    if (reasons.size > 0 || effect === undefined) {
      return { verdict: "DENY", reasons: ASSET_DENY_REASONS.filter((reason) => reasons.has(reason)) };
    }
    return { verdict: "ALLOW", effect };
  };

  if (!actionShapeOk(plan)) deny("INVALID_ACTION");
  if (!mandateShape(mandate)) deny("INVALID_MANDATE");
  if (!snapshotShapeOk(snapshot)) deny("INVALID_SNAPSHOT");
  if (!isBig(now, 0n, U64_MAX)) deny("INVALID_SNAPSHOT");
  if (reasons.size > 0) return finish();

  const action = plan as AssetActionPlan;
  const active = mandate as AssetMandate;
  const state = snapshot as AssetVaultSnapshot;
  const terms = active.params;
  const asset: AssetIndex | undefined =
    action.asset === terms.usdc ? ASSET_USDC : action.asset === terms.xlm ? ASSET_XLM : undefined;
  const allowedAsset = asset !== undefined && allowsAsset(terms.mode, asset);

  if (action.networkId !== terms.networkId || state.networkId !== terms.networkId) deny("NETWORK_MISMATCH");
  if (action.vault !== terms.vault || state.vault !== terms.vault) deny("VAULT_MISMATCH");
  if (state.mode !== terms.mode) deny("MODE_MISMATCH");
  if (action.mandateHash !== active.hash) deny("MANDATE_HASH_MISMATCH");
  if (action.epoch !== active.epoch) deny("EPOCH_MISMATCH");
  if (action.agent !== terms.agent) deny("AGENT_MISMATCH");
  if (active.paused) deny("PAUSED");
  if (now >= terms.expiresAt) deny("EXPIRED");
  if (active.agentRevoked) deny("AGENT_REVOKED");
  if (now >= terms.agentExpiresAt) deny("AGENT_EXPIRED");

  if (action.action !== "SUPPLY" && action.action !== "WITHDRAW" && action.action !== "EXPENSE") deny("ACTION_NOT_ALLOWED");
  if (action.action === "EXPENSE" && terms.expensePayee.length === 0) deny("ACTION_NOT_ALLOWED");
  if (!allowedAsset) deny("ASSET_NOT_ALLOWED");
  if (now > action.deadline) deny("DEADLINE_PASSED");
  if (state.usedNonces.includes(action.nonce)) deny("NONCE_USED");
  if (action.amount <= 0n || action.amount > I128_MAX || action.minEffect < 0n || action.minEffect > I128_MAX) deny("BAD_AMOUNT");

  let effect: AssetEffect | undefined;

  // Everything below is per asset; an asset the mode does not accept stops here with ASSET_NOT_ALLOWED.
  if (asset !== undefined && allowedAsset) {
    const amount = action.amount;
    const safeAmount = amount > 0n && amount <= I128_MAX ? amount : 0n;
    const termsAsset = terms.assets[asset];
    const rule = terms.pools.find((r) => r.pool === action.pool && r.asset === asset);
    const position = state.positions.find((p) => p.pool === action.pool && p.asset === asset);

    // Target checks: pools for SUPPLY/WITHDRAW; the one fixed payee for EXPENSE (never caller-chosen).
    if (action.action === "EXPENSE") {
      const payee = terms.expensePayee[0];
      if (payee !== undefined && (action.pool !== payee || forbiddenPayee(terms, state, payee))) deny("EXPENSE_DENIED");
    } else if (action.action === "SUPPLY" || action.action === "WITHDRAW") {
      if (!rule) deny("POOL_NOT_ALLOWED");
      if (rule && (!position || position.wasmHash !== rule.wasmHash)) deny("POOL_WASM_MISMATCH");
    }

    if (amount > termsAsset.maxAction) deny("ACTION_LIMIT_EXCEEDED");

    if (action.action === "SUPPLY" || action.action === "EXPENSE") {
      if (state.agentSpent[asset] > termsAsset.agentBudget || amount > termsAsset.agentBudget - state.agentSpent[asset]) {
        deny("BUDGET_EXCEEDED");
      }
      if (windowUse(state.agentWindow[asset], now, terms.periodSecs, amount) > termsAsset.maxPeriodSpend) {
        deny("PERIOD_LIMIT_EXCEEDED");
      }
    }

    if (action.action === "EXPENSE") {
      // Docs 3.6 EXPENSE order: payee, S > 0, all holders approved, expense_max_op, expense window, available, reserve.
      if (state.totalShares === 0n) deny("INSOLVENT");
      if (!holdersApproved(state)) deny("HOLDER_UNAPPROVED");
      const opOver = amount > termsAsset.expenseMaxOp;
      const periodOver = windowUse(state.expenseWindow[asset], now, terms.periodSecs, amount) > termsAsset.expenseMaxPeriod;
      if (opOver || periodOver) deny("EXPENSE_CAP");
      if (amount > available(state, asset)) deny("INSUFFICIENT_LIQUIDITY");
      if (safeAmount > 0n && safeAmount <= state.free[asset]) {
        const freeAfter = state.free[asset] - safeAmount;
        const heldAfter = holdingsFloor(state, asset) - safeAmount;
        const need = requiredCash(heldAfter, state, termsAsset.minLiquidBps);
        if (need === null || heldAfter > I128_MAX) deny("OVERFLOW");
        else if (freeAfter < need) deny("LIQUID_RESERVE");
        else effect = { action: "EXPENSE", asset, paid: safeAmount, held: heldAfter };
      }
    } else if (action.action === "SUPPLY") {
      // A position is opened only while fewer than two others of the asset are open (docs 3.6).
      const others = state.positions.filter((p) => p.asset === asset && p.bTokens > 0n && p.pool !== action.pool);
      if ((position?.bTokens ?? 0n) === 0n && others.length >= MAX_POOLS_PER_ASSET) deny("TOO_MANY_POOLS");
      // A group with no shares never accepts agent supply.
      if (state.totalShares === 0n) deny("INSOLVENT");
      if (amount > available(state, asset)) deny("INSUFFICIENT_LIQUIDITY");
      if (position && safeAmount > 0n && safeAmount <= state.free[asset] && position.rate > 0n) {
        const freeAfter = state.free[asset] - safeAmount;
        const before = positionValue(position);
        if (before > I128_MAX) deny("OVERFLOW");
        const minted = floorDiv(safeAmount, RATE_SCALE, position.rate);
        const after = positionValue({ ...position, bTokens: position.bTokens + minted });
        if (before <= I128_MAX && after > I128_MAX) deny("OVERFLOW");
        const gain = after - before;
        if (gain <= 0n || gain < action.minEffect) deny("MIN_EFFECT_TOO_LOW");
        const heldAfter = holdingsFloor(state, asset, position.pool, position.bTokens + minted) - safeAmount;
        const need = requiredCash(heldAfter, state, termsAsset.minLiquidBps);
        if (heldAfter > I128_MAX || need === null) deny("OVERFLOW");
        else {
          if (freeAfter < need) deny("LIQUID_RESERVE");
          if (rule) {
            const limit = floorDiv(heldAfter, BigInt(rule.maxExposureBps), BPS);
            if (after > limit) deny("EXPOSURE_LIMIT");
          }
          if (reasons.size === 0) effect = { action: "SUPPLY", asset, gain, held: heldAfter, position: after };
        }
      }
    } else if (action.action === "WITHDRAW") {
      if (position && safeAmount > 0n) {
        const before = positionValue(position);
        if (before > I128_MAX) deny("OVERFLOW");
        if (safeAmount > before) deny("POSITION_INSUFFICIENT");
        else if (before <= I128_MAX) {
          const burn = ceilDiv(safeAmount, RATE_SCALE, position.rate);
          const burnt = burn >= position.bTokens ? position.bTokens : burn;
          const receipt = burnt >= position.bTokens ? (safeAmount < before ? safeAmount : before) : safeAmount;
          // An agent may never sign away part of what it takes out of a pool: it signs at least the amount.
          if (action.minEffect < safeAmount || receipt <= 0n || receipt < action.minEffect) deny("MIN_EFFECT_TOO_LOW");
          if (receipt > position.liquidity) deny("INSUFFICIENT_LIQUIDITY");
          const after = positionValue({ ...position, bTokens: position.bTokens - burnt });
          if (after > I128_MAX) deny("OVERFLOW");
          else if (reasons.size === 0) effect = { action: "WITHDRAW", asset, receipt, position: after };
        }
      }
    }
  }

  return finish(effect);
}
