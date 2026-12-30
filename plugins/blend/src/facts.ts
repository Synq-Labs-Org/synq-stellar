/**
 * Read-only facts for one reviewed Blend test pool. Uses only the reads this plugin already performs on testnet:
 * no new network, provider, registry or main-network call. Any figure that was not read is null, never 0.
 */
import { Address, xdr } from "@stellar/stellar-sdk";
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import {
  availableLiquidity, backstopMeetsMinimum, bTokens, debtValue, dTokens, rateQuotes, supplyValue, utilisation,
  type Atoms,
} from "./math.ts";
import { BLEND_POOL, MAIN_POOL, type LendingPoolPin } from "./pins.ts";

export type BlendStateWord = "active" | "on ice" | "frozen" | "being set up";

const PINNED_CODE: string = BLEND_POOL.wasmHash;

export const BLEND_CODE_CHANGED = "this pool's code changed" as const;

export interface BlendReserveFacts {
  readonly address: string;
  readonly asset: string;
  readonly decimals: number;
  readonly enabled: boolean | null;
  readonly cFactor: bigint | null;
  readonly lFactor: bigint | null;
  readonly maxUtil: bigint | null;
  readonly suppliedAtoms: Atoms | null;
  readonly borrowedAtoms: Atoms | null;
  readonly cashAtoms: Atoms | null;
  /** Smaller of cash and what the pool lets out (utilisation kept below 100% at 7 decimals). Null if either is unread. */
  readonly freeAtoms: Atoms | null;
  /** 7 decimals, rounded up. */
  readonly utilisation7: bigint | null;
  /** Annual supply/borrow rates scaled by 1e18, leaving out reward coins. */
  readonly supplyAprWad: bigint | null;
  readonly borrowAprWad: bigint | null;
  readonly oraclePriceAtoms: bigint | null;
  readonly oracleFeedTime: bigint | null;
  readonly ledgerTime: bigint | null;
}

export interface BlendBackstopFacts {
  readonly tokens: bigint;
  readonly blnd: Atoms;
  readonly usdc: Atoms;
  readonly meetsMinimum: boolean;
  /** Share of the cushion waiting to leave (7 decimals), or null if the field was not returned. */
  readonly q4wPct: bigint | null;
}

export interface BlendPoolFacts {
  readonly protocol: "blend";
  readonly kind: "LENDING";
  readonly network: "TEST";
  readonly address: string;
  readonly reviewedOn: string;
  readonly codeHash: string | null;
  readonly pinnedCodeHash: string;
  readonly codeChanged: boolean;
  readonly codeNote: string | null;
  readonly status: number | null;
  readonly stateWord: BlendStateWord | null;
  readonly admin: string | null;
  readonly oracle: string | null;
  readonly oracleKind: "mock" | "test feed" | "other" | null;
  readonly backstopTakeRate: bigint | null;
  readonly backstop: BlendBackstopFacts | null;
  readonly reserves: readonly BlendReserveFacts[] | null;
  readonly ledger: number | null;
  /** Oldest reserve ledger time in seconds, or null if not read. */
  readonly ledgerTime: bigint | null;
  /** Local wall clock when the read ran, unix seconds. */
  readonly observedTime: bigint;
  /* Always null without a new source or stored history; listed in `missing`. */
  readonly badDebt: null;
  readonly valueUsdAtoms: null;
  readonly ageFirstSeen: null;
  readonly adminBehind: null;
  readonly audits: null;
  readonly missing: readonly string[];
}

const addressArg = (a: string): xdr.ScVal => Address.fromString(a).toScVal();

const asBigInt = (v: unknown): bigint | null =>
  typeof v === "bigint" && v >= 0n ? v : typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : null;

export function blendStateWord(status: number): BlendStateWord {
  if (status >= 6) return "being set up";
  if (status >= 4) return "frozen";
  if (status >= 2) return "on ice";
  return "active";
}

export interface BlendFactsOptions {
  readonly now?: () => Date;
  /** Which reviewed pool; the long-standing one where none is named. */
  readonly pool?: LendingPoolPin;
}

export async function readBlendPoolFacts(client: ChainClient, options: BlendFactsOptions = {}): Promise<BlendPoolFacts> {
  const observedTime = BigInt(Math.floor((options.now?.() ?? new Date()).getTime() / 1000));
  const missing: string[] = [
    "badDebt: not read from backstop positions",
    "valueUsdAtoms: no two independent market price feeds for this test pool",
    "ageFirstSeen: no stored pool history yet",
    "adminBehind: cannot see who holds a key or how many signatures it needs",
    "audits: no dated audit file wired for this pool",
  ];

  const pin = options.pool ?? MAIN_POOL;
  const backstopPin = pin.deployment.backstop;
  const poolId = await readContractIdentity(client, pin.address).catch(() => null);
  const codeHash = poolId?.wasmHash ?? null;
  const codeChanged = codeHash !== null && codeHash !== PINNED_CODE;

  if (poolId === null || codeHash === null || codeChanged) {
    if (codeHash === null) missing.push("codeHash: could not read pool contract identity");
    return {
      protocol: "blend",
      kind: "LENDING",
      network: "TEST",
      address: pin.address,
      reviewedOn: pin.reviewedOn,
      codeHash,
      pinnedCodeHash: PINNED_CODE,
      codeChanged,
      codeNote: codeChanged ? BLEND_CODE_CHANGED : null,
      status: null,
      stateWord: null,
      admin: null,
      oracle: null,
      oracleKind: null,
      backstopTakeRate: null,
      backstop: null,
      reserves: null,
      ledger: poolId?.ledger ?? null,
      ledgerTime: null,
      observedTime,
      badDebt: null,
      valueUsdAtoms: null,
      ageFirstSeen: null,
      adminBehind: null,
      audits: null,
      missing: [...missing, "poolState: not read because pool identity was not confirmed"],
    };
  }

  const [adminRead, configRead, backstopId, backstopDataRead] = await Promise.all([
    readContract(client, pin.address, "get_admin").catch(() => null),
    readContract(client, pin.address, "get_config").catch(() => null),
    readContractIdentity(client, backstopPin.address).catch(() => null),
    readContract(client, backstopPin.address, "pool_data", [addressArg(pin.address)]).catch(() => null),
  ]);

  const admin = typeof adminRead?.value === "string" ? adminRead.value : null;
  if (admin === null) missing.push("admin: could not read get_admin");

  const cfg = asRecord(configRead?.value);
  const statusRaw = cfg ? asBigInt(cfg.status) : null;
  const status = statusRaw !== null && statusRaw <= 6n ? Number(statusRaw) : null;
  const stateWord = status !== null ? blendStateWord(status) : null;
  const oracle = typeof cfg?.oracle === "string" ? cfg.oracle : null;
  const oracleKind = oracle === null ? null : oracle !== pin.oracle.address ? "other" : pin.priceControl === "TEST_FEED" ? "test feed" : "mock";
  const backstopTakeRate = cfg ? asBigInt(cfg.bstop_rate) : null;
  if (status === null) missing.push("status: could not read get_config");
  if (oracle === null) missing.push("oracle: could not read get_config");
  if (backstopTakeRate === null) missing.push("backstopTakeRate: could not read get_config");

  const backstopOk = backstopId?.wasmHash === backstopPin.wasmHash;
  let backstop: BlendBackstopFacts | null = null;
  if (backstopOk) {
    const data = asRecord(backstopDataRead?.value);
    const tokens = data ? asBigInt(data.tokens) : null;
    const blnd = data ? asBigInt(data.blnd) : null;
    const usdc = data ? asBigInt(data.usdc) : null;
    if (tokens !== null && blnd !== null && usdc !== null) {
      const q4wPct = data ? asBigInt(data.q4w_pct) : null;
      if (q4wPct === null) missing.push("backstop.q4wPct: not returned by pool_data");
      backstop = { tokens, blnd, usdc, meetsMinimum: backstopMeetsMinimum(blnd, usdc), q4wPct };
    } else {
      missing.push("backstop: could not read pool_data");
    }
  } else {
    missing.push("backstop: backstop contract identity was not confirmed");
  }

  let ledger: number | null = poolId.ledger;
  const trackLedger = (n: number | undefined) => {
    if (typeof n === "number") ledger = ledger === null ? n : Math.min(ledger, n);
  };
  trackLedger(adminRead?.ledger);
  trackLedger(configRead?.ledger);
  trackLedger(backstopDataRead?.ledger);

  const reserves = await Promise.all(pin.reserves.map(async (coin): Promise<BlendReserveFacts> => {
    const [reserveRead, cashRead, priceRead] = await Promise.all([
      readContract(client, pin.address, "get_reserve", [addressArg(coin.address)]).catch(() => null),
      readContract(client, coin.address, "balance", [addressArg(pin.address)]).catch(() => null),
      oracle === pin.oracle.address
        ? readContract(client, pin.oracle.address, "lastprice", [
          xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Stellar"), addressArg(coin.address)]),
        ]).catch(() => null)
        : Promise.resolve(null),
    ]);
    trackLedger(reserveRead?.ledger);
    trackLedger(cashRead?.ledger);
    trackLedger(priceRead?.ledger);

    const top = asRecord(reserveRead?.value);
    const c = asRecord(top?.config);
    const d = asRecord(top?.data);
    const cashAtoms = cashRead ? asBigInt(cashRead.value) : null;
    if (cashAtoms === null) missing.push(`reserves.${coin.asset.split(":")[0]}.cashAtoms: could not read balance(pool)`);

    const bSupplyRaw = d ? asBigInt(d.b_supply) : null;
    const dSupplyRaw = d ? asBigInt(d.d_supply) : null;
    const bRate = d ? asBigInt(d.b_rate) : null;
    const dRate = d ? asBigInt(d.d_rate) : null;
    const irMod = d ? asBigInt(d.ir_mod) : null;
    const ledgerTime = d ? asBigInt(d.last_time) : null;

    const suppliedAtoms = bSupplyRaw !== null && bRate !== null && bRate > 0n ? supplyValue(bTokens(bSupplyRaw), bRate) : null;
    const borrowedAtoms = dSupplyRaw !== null && dRate !== null && dRate > 0n ? debtValue(dTokens(dSupplyRaw), dRate) : null;
    const utilisation7 = suppliedAtoms !== null && borrowedAtoms !== null ? utilisation(borrowedAtoms, suppliedAtoms) : null;
    const freeAtoms =
      bSupplyRaw !== null && dSupplyRaw !== null && bRate !== null && dRate !== null && bRate > 0n && dRate > 0n && cashAtoms !== null
        ? availableLiquidity({ bSupply: bTokens(bSupplyRaw), dSupply: dTokens(dSupplyRaw), bRate, dRate, cash: cashAtoms })
        : null;

    const targetUtil = c ? asBigInt(c.util) : null;
    const rBase = c ? asBigInt(c.r_base) : null;
    const rOne = c ? asBigInt(c.r_one) : null;
    const rTwo = c ? asBigInt(c.r_two) : null;
    const rThree = c ? asBigInt(c.r_three) : null;
    const canRate =
      bSupplyRaw !== null && dSupplyRaw !== null && bRate !== null && dRate !== null && bRate > 0n && dRate > 0n
      && cashAtoms !== null && targetUtil !== null && targetUtil > 0n
      && rBase !== null && rOne !== null && rTwo !== null && rThree !== null
      && irMod !== null && backstopTakeRate !== null;
    const rates = canRate
      ? rateQuotes({
        bSupply: bTokens(bSupplyRaw), dSupply: dTokens(dSupplyRaw), bRate, dRate, cash: cashAtoms,
        targetUtil, rBase, rOne, rTwo, rThree, irMod,
      }, backstopTakeRate)
      : null;

    const p = asRecord(priceRead?.value);
    const oraclePriceAtoms = p ? asBigInt(p.price) : null;
    const oracleFeedTime = p ? asBigInt(p.timestamp) : null;
    if (oraclePriceAtoms === null) missing.push(`reserves.${coin.asset.split(":")[0]}.oraclePriceAtoms: could not read lastprice`);

    return {
      address: coin.address,
      asset: coin.asset,
      decimals: 7,
      enabled: typeof c?.enabled === "boolean" ? c.enabled : null,
      cFactor: c ? asBigInt(c.c_factor) : null,
      lFactor: c ? asBigInt(c.l_factor) : null,
      maxUtil: c ? asBigInt(c.max_util) : null,
      suppliedAtoms,
      borrowedAtoms,
      cashAtoms,
      freeAtoms,
      utilisation7,
      supplyAprWad: rates?.supply.rateWad ?? null,
      borrowAprWad: rates?.borrow.rateWad ?? null,
      oraclePriceAtoms,
      oracleFeedTime,
      ledgerTime,
    };
  }));

  const reserveTimes = reserves.map((r) => r.ledgerTime).filter((t): t is bigint => t !== null);
  const ledgerTime = reserveTimes.length > 0 ? reserveTimes.reduce((a, b) => (b < a ? b : a)) : null;

  return {
    protocol: "blend",
    kind: "LENDING",
    network: "TEST",
    address: pin.address,
    reviewedOn: pin.reviewedOn,
    codeHash,
    pinnedCodeHash: PINNED_CODE,
    codeChanged: false,
    codeNote: null,
    status,
    stateWord,
    admin,
    oracle,
    oracleKind,
    backstopTakeRate,
    backstop,
    reserves,
    ledger,
    ledgerTime,
    observedTime,
    badDebt: null,
    valueUsdAtoms: null,
    ageFirstSeen: null,
    adminBehind: null,
    audits: null,
    missing,
  };
}
