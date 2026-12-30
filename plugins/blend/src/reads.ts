/** Read-only access to the pinned pool. Simulations and ledger entry reads only; nothing is signed or sent. */
import { createHash } from "node:crypto";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import { readContract, readContractIdentity, type ChainClient, type ContractRead } from "@sync-stellar/chain-stellar";
import type { Health as PluginHealth, Observation } from "@sync-stellar/plugin-sdk";
import {
  availableLiquidity, bTokens, dTokens, debtValue, health, rateQuotes, supplyValue, utilisation,
  type AprQuote, type Atoms, type BTokens, type DTokens, type HealthLeg, type Liquidity, type RateCurve,
} from "./math.ts";
import {
  BLEND_BACKSTOP, BLEND_DEPLOYMENTS, BLEND_FACTORY, BLEND_ORACLE, BLEND_POOL, BLEND_RESERVES, lendingPool, MANIFEST, PLUGIN_ID, TRUST,
  type BlendDeployment,
} from "./pins.ts";
import { reserveTokenId, type SimulationClock } from "./simulation.ts";

/** Reads of one snapshot may straddle at most this many ledgers. */
export const MAX_LEDGER_SPREAD = 2;

const addressArg = (a: string): xdr.ScVal => nativeToScVal(Address.fromString(a));

export interface ReserveState extends Liquidity, RateCurve, SimulationClock {
  readonly address: string;
  readonly index: number;
  readonly decimals: number;
  readonly enabled: boolean;
  readonly cFactor: bigint;
  readonly lFactor: bigint;
  readonly maxUtil: bigint;
  readonly supplyCap: Atoms;
  /** Last emission update of the supply and debt tokens; null when the reserve emits nothing. */
  readonly supplyEmissionTime: bigint | null;
  readonly debtEmissionTime: bigint | null;
  /** null when the oracle has no record. */
  readonly price: { readonly atoms: bigint; readonly feedTime: bigint } | null;
}

export interface Holding {
  readonly supply: BTokens;
  readonly collateral: BTokens;
  readonly debt: DTokens;
}

/** The backstop's deposits for this pool (backstop `pool_data`), 7 decimals. */
export interface BackstopState {
  readonly tokens: bigint;
  readonly blnd: Atoms;
  readonly usdc: Atoms;
}

export interface Snapshot {
  /** null when the backstop could not be read or confirmed: no new positions, exits unaffected. */
  readonly backstop: BackstopState | null;
  readonly holder: string;
  readonly status: number;
  readonly maxPositions: number;
  readonly minCollateral: bigint;
  readonly backstopTakeRate: bigint;
  /** In reserve-index order. */
  readonly reserves: readonly ReserveState[];
  readonly holdings: readonly Holding[];
  /** Oldest ledger among the reads, and its timestamp. */
  readonly ledger: number;
  readonly ledgerTime: bigint;
  readonly latestLedger: number;
}

interface RawReserve {
  readonly pin: (typeof BLEND_RESERVES)[number];
  readonly index: number;
  readonly raw: ContractRead;
  readonly cash: unknown;
  readonly price: unknown;
  readonly supplyEmissionTime: bigint | null;
  readonly debtEmissionTime: bigint | null;
}

const fail = (fn: string): never => {
  throw new Refusal("READ_FAILED", { contract: BLEND_POOL.address, fn, error: "unexpected shape" });
};
const int = (v: unknown, fn: string): bigint =>
  typeof v === "bigint" ? v : typeof v === "number" && Number.isSafeInteger(v) ? BigInt(v) : fail(fn);
const record = (v: unknown, fn: string): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : fail(fn);
const positive = (v: bigint, fn: string): bigint => (v > 0n ? v : fail(fn));

async function identityProblems(client: ChainClient): Promise<{ reasons: string[]; ledger: number | null }> {
  const reasons: string[] = [];
  let ledger: number | null = null;
  const check = async (name: string, test: () => Promise<boolean>) => {
    try {
      if (!(await test())) reasons.push(`${name}: MISMATCH`);
    } catch (error) {
      reasons.push(`${name}: ${error instanceof Refusal ? error.code : "PROBE_FAILED"}`);
    }
  };
  await Promise.all([
    ...MANIFEST.contracts.map((pin) => check(pin.role, async () => {
      const seen = await readContractIdentity(client, pin.address);
      ledger = ledger === null ? seen.ledger : Math.min(ledger, seen.ledger);
      const reserve = BLEND_RESERVES.find((r) => r.address === pin.address);
      return seen.wasmHash === pin.wasmHash && (!reserve || seen.asset === reserve.asset);
    })),
    check("factory.is_pool", async () =>
      (await readContract(client, BLEND_FACTORY.address, "is_pool", [addressArg(BLEND_POOL.address)])).value === true),
    check("pool.admin", async () => (await readContract(client, BLEND_POOL.address, "get_admin")).value === BLEND_POOL.admin),
    check("pool.oracle", async () =>
      record((await readContract(client, BLEND_POOL.address, "get_config")).value, "get_config")["oracle"] === BLEND_ORACLE.address),
    check("pool.reserve_list", async () => {
      const list = (await readContract(client, BLEND_POOL.address, "get_reserve_list")).value;
      return Array.isArray(list) && list.length === BLEND_RESERVES.length && BLEND_RESERVES.every((r, i) => list[i] === r.address);
    }),
    check("oracle.decimals", async () =>
      (await readContract(client, BLEND_ORACLE.address, "decimals")).value === BLEND_ORACLE.decimals),
  ]);
  return { reasons: reasons.sort(), ledger };
}

/** Any mismatch or unreadable identity disables the adapter. */
export async function probeBlend(client: ChainClient): Promise<PluginHealth> {
  const { reasons, ledger } = await identityProblems(client);
  return { pluginId: PLUGIN_ID, status: reasons.length === 0 ? "ENABLED" : "DISABLED", reasons, ledger };
}

/** null when it cannot be read. */
async function readBackstop(
  client: ChainClient, pool: string, reads: ContractRead[], backstop: string = BLEND_BACKSTOP.address,
): Promise<BackstopState | null> {
  try {
    const out = await readContract(client, backstop, "pool_data", [addressArg(pool)]);
    const data = record(out.value, "pool_data");
    const state = { tokens: int(data["tokens"], "pool_data"), blnd: int(data["blnd"], "pool_data"), usdc: int(data["usdc"], "pool_data") };
    reads.push(out);
    return state;
  } catch {
    return null;
  }
}

export interface PoolStanding {
  readonly pool: string;
  readonly status: number;
  /** null when the backstop could not be read or confirmed. */
  readonly backstop: BackstopState | null;
  /** Oldest ledger among the reads. */
  readonly ledger: number;
  readonly digest: string;
}

/**
 * The factory that made the pool, with that factory's answer. A reviewed pool is asked of its own factory only, so it
 * can never be taken for the other deployment's; any other pool of the pinned code is looked for in both.
 */
async function madeBy(client: ChainClient, pool: string): Promise<{ deployment: BlendDeployment; listed: ContractRead } | null> {
  const known = lendingPool(pool);
  for (const deployment of known ? [known.deployment] : BLEND_DEPLOYMENTS) {
    const listed = await readContract(client, deployment.factory.address, "is_pool", [addressArg(pool)]);
    if (listed.value === true) return { deployment, listed };
  }
  return null;
}

/**
 * What decides whether `pool` takes new money, for any pool of a pinned factory: its status and its own deployment's
 * backstop. Refuses a contract that is not such a pool. Holdings, reserves and prices are not read.
 */
export async function readPoolStanding(client: ChainClient, pool: string): Promise<PoolStanding> {
  const reads: ContractRead[] = [];
  const [poolId, made, config] = await Promise.all([
    readContractIdentity(client, pool),
    madeBy(client, pool),
    readContract(client, pool, "get_config"),
  ]);
  if (poolId.wasmHash !== BLEND_POOL.wasmHash || !made) {
    throw new Refusal("CAPABILITY_DISABLED", { pluginId: PLUGIN_ID, reasons: `not a pinned-code factory pool: ${pool}` });
  }
  reads.push(made.listed, config);
  const pinned = made.deployment.backstop;
  const backstopId = await readContractIdentity(client, pinned.address).catch(() => null);
  const backstop = backstopId?.wasmHash === pinned.wasmHash ? await readBackstop(client, pool, reads, pinned.address) : null;
  const digest = createHash("sha256");
  for (const x of reads.map((r) => r.raw.toXdr("base64")).sort()) digest.update(x);
  return {
    pool,
    status: Number(int(record(config.value, "get_config")["status"], "get_config")),
    backstop,
    ledger: Math.min(poolId.ledger, ...reads.map((r) => r.ledger)),
    digest: digest.digest("hex"),
  };
}

/** Probes identity, then reads the pool, `holder`'s positions and the pool oracle. */
export async function readSnapshot(
  client: ChainClient, holder: string, options: { now?: () => Date } = {},
): Promise<Observation<Snapshot>> {
  const probe = await probeBlend(client);
  // An unconfirmed backstop must not strand funds: it only withholds the backstop state, which stops new positions.
  const backstopConfirmed = !probe.reasons.some((r) => r.startsWith("backstop: "));
  const blocking = probe.reasons.filter((r) => !r.startsWith("backstop: "));
  if (blocking.length > 0) throw new Refusal("CAPABILITY_DISABLED", { pluginId: PLUGIN_ID, reasons: blocking.join("; ") });

  const reads: ContractRead[] = [];
  const call = async (contract: string, fn: string, args: xdr.ScVal[] = []) => {
    const out = await readContract(client, contract, fn, args);
    reads.push(out);
    return out.value;
  };
  const emission = async (index: number, kind: "SUPPLY" | "DEBT"): Promise<bigint | null> => {
    const value = await call(BLEND_POOL.address, "get_reserve_emissions", [nativeToScVal(reserveTokenId(index, kind), { type: "u32" })]);
    return value === null || value === undefined ? null : int(record(value, "get_reserve_emissions")["last_time"], "get_reserve_emissions");
  };

  const [backstop, config, positions, perReserve] = await Promise.all([
    backstopConfirmed ? readBackstop(client, BLEND_POOL.address, reads) : null,
    call(BLEND_POOL.address, "get_config"),
    call(BLEND_POOL.address, "get_positions", [addressArg(holder)]),
    Promise.all(BLEND_RESERVES.map(async (pin, index): Promise<RawReserve> => {
      const [raw, cash, price, supplyEmissionTime, debtEmissionTime] = await Promise.all([
        readContract(client, BLEND_POOL.address, "get_reserve", [addressArg(pin.address)]),
        call(pin.address, "balance", [addressArg(BLEND_POOL.address)]),
        call(BLEND_ORACLE.address, "lastprice", [xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Stellar"), addressArg(pin.address)])]),
        emission(index, "SUPPLY"),
        emission(index, "DEBT"),
      ]);
      reads.push(raw);
      return { pin, index, raw, cash, price, supplyEmissionTime, debtEmissionTime };
    })),
  ]);

  const ledgers = reads.map((r) => r.ledger);
  const ledger = Math.min(...ledgers);
  const latestLedger = Math.max(...ledgers);
  if (latestLedger - ledger > MAX_LEDGER_SPREAD) {
    throw new Refusal("INCOHERENT_SNAPSHOT", { fromLedger: String(ledger), toLedger: String(latestLedger) });
  }

  const reserves = perReserve.map((r): ReserveState => {
    const fn = "get_reserve";
    const top = record(r.raw.value, fn);
    const c = record(top["config"], fn);
    const d = record(top["data"], fn);
    if (top["asset"] !== r.pin.address || Number(int(c["index"], fn)) !== r.index || int(c["decimals"], fn) !== 7n) fail(fn);
    const p = r.price === null || r.price === undefined ? null : record(r.price, "lastprice");
    return {
      address: r.pin.address,
      index: r.index,
      decimals: 7,
      enabled: c["enabled"] === true,
      cFactor: int(c["c_factor"], fn),
      lFactor: positive(int(c["l_factor"], fn), fn),
      targetUtil: positive(int(c["util"], fn), fn),
      maxUtil: int(c["max_util"], fn),
      rBase: int(c["r_base"], fn),
      rOne: int(c["r_one"], fn),
      rTwo: int(c["r_two"], fn),
      rThree: int(c["r_three"], fn),
      supplyCap: int(c["supply_cap"], fn),
      irMod: int(d["ir_mod"], fn),
      bRate: positive(int(d["b_rate"], fn), fn),
      dRate: positive(int(d["d_rate"], fn), fn),
      bSupply: bTokens(int(d["b_supply"], fn)),
      dSupply: dTokens(int(d["d_supply"], fn)),
      cash: int(r.cash, "balance"),
      // get_reserve accrues to the simulated ledger, so last_time is that ledger's timestamp.
      ledgerTime: int(d["last_time"], fn),
      ledger: r.raw.ledger,
      price: p === null ? null : { atoms: int(p["price"], "lastprice"), feedTime: int(p["timestamp"], "lastprice") },
      supplyEmissionTime: r.supplyEmissionTime,
      debtEmissionTime: r.debtEmissionTime,
    };
  });

  const maps = record(positions, "get_positions");
  const amounts = (key: string, index: number): bigint => {
    const v = record(maps[key], "get_positions")[String(index)];
    return v === undefined ? 0n : int(v, "get_positions");
  };
  const cfg = record(config, "get_config");
  const value: Snapshot = {
    backstop,
    holder,
    status: Number(int(cfg["status"], "get_config")),
    maxPositions: Number(int(cfg["max_positions"], "get_config")),
    minCollateral: int(cfg["min_collateral"], "get_config"),
    backstopTakeRate: int(cfg["bstop_rate"], "get_config"),
    reserves,
    holdings: reserves.map((r) => ({
      supply: bTokens(amounts("supply", r.index)),
      collateral: bTokens(amounts("collateral", r.index)),
      debt: dTokens(amounts("liabilities", r.index)),
    })),
    ledger,
    ledgerTime: reserves.reduce((a, r) => (r.ledgerTime < a ? r.ledgerTime : a), reserves[0]!.ledgerTime),
    latestLedger,
  };
  const digest = createHash("sha256");
  for (const x of reads.map((r) => r.raw.toXdr("base64")).sort()) digest.update(x);
  return {
    value,
    ledger,
    observedAt: (options.now?.() ?? new Date()).toISOString(),
    source: `blend-pool:${BLEND_POOL.address}`,
    networkId: client.network.networkId,
    evidenceHash: digest.digest("hex"),
  };
}

export function reserveOf(snapshot: Snapshot, asset: string): { reserve: ReserveState; holding: Holding } {
  const i = snapshot.reserves.findIndex((r) => r.address === asset);
  const reserve = snapshot.reserves[i];
  const holding = snapshot.holdings[i];
  if (!reserve || !holding) throw new Refusal("ASSET_NOT_PINNED", { asset });
  return { reserve, holding };
}

export interface ReserveView {
  readonly asset: string;
  readonly supplied: Atoms;
  readonly borrowed: Atoms;
  /** 7 decimals. */
  readonly utilisation: bigint;
  readonly availableLiquidity: Atoms;
  readonly rates: { readonly supply: AprQuote; readonly borrow: AprQuote; readonly incentivesIncluded: false };
  readonly ledger: number;
  readonly ledgerTime: bigint;
  readonly trust: typeof TRUST;
}

export function reserveView(snapshot: Snapshot, asset: string): ReserveView {
  const { reserve: r } = reserveOf(snapshot, asset);
  const supplied = supplyValue(r.bSupply, r.bRate);
  const borrowed = debtValue(r.dSupply, r.dRate);
  return {
    asset,
    supplied,
    borrowed,
    utilisation: utilisation(borrowed, supplied),
    availableLiquidity: availableLiquidity(r),
    rates: { ...rateQuotes(r, snapshot.backstopTakeRate), incentivesIncluded: false },
    ledger: r.ledger,
    ledgerTime: r.ledgerTime,
    trust: TRUST,
  };
}

export interface AssetPosition {
  readonly asset: string;
  readonly supplyBTokens: BTokens;
  readonly supplyAtoms: Atoms;
  readonly collateralBTokens: BTokens;
  readonly collateralAtoms: Atoms;
  readonly debtDTokens: DTokens;
  readonly debtAtoms: Atoms;
}

export type PositionHealth =
  | { readonly status: "NO_DEBT" }
  | { readonly status: "OK"; readonly bps: bigint; readonly oldestPriceTime: bigint }
  | { readonly status: "STALE_ORACLE" | "MISSING_PRICE" | "INVALID_PRICE"; readonly asset: string };

/** Health from post-change holdings, or why it cannot be computed. */
export function positionHealth(
  snapshot: Snapshot, holdings: readonly Holding[], maxPriceAgeSecs: bigint,
): { health: PositionHealth; collateralBase: bigint } {
  if (holdings.every((h) => h.debt === 0n)) return { health: { status: "NO_DEBT" }, collateralBase: 0n };
  const legs: HealthLeg[] = [];
  let oldest: bigint | null = null;
  for (const [i, r] of snapshot.reserves.entries()) {
    const h = holdings[i]!;
    if (h.collateral === 0n && h.debt === 0n) continue;
    const bad = (status: "STALE_ORACLE" | "MISSING_PRICE" | "INVALID_PRICE") =>
      ({ health: { status, asset: r.address }, collateralBase: 0n });
    if (!r.price) return bad("MISSING_PRICE");
    if (r.price.atoms <= 0n || r.price.feedTime <= 0n || r.price.feedTime > r.ledgerTime) return bad("INVALID_PRICE");
    if (r.ledgerTime - r.price.feedTime > maxPriceAgeSecs) return bad("STALE_ORACLE");
    if (oldest === null || r.price.feedTime < oldest) oldest = r.price.feedTime;
    legs.push({ ...r, collateral: h.collateral, debt: h.debt, price: r.price.atoms });
  }
  const out = health(legs);
  return { health: { status: "OK", bps: out.bps!, oldestPriceTime: oldest! }, collateralBase: out.collateralBase };
}

export interface PositionView {
  readonly holder: string;
  readonly assets: readonly AssetPosition[];
  readonly health: PositionHealth;
  readonly ledger: number;
  readonly ledgerTime: bigint;
  readonly trust: typeof TRUST;
}

/** Supply and collateral are rounded down, debt up. */
export function positionView(snapshot: Snapshot, maxPriceAgeSecs: bigint): PositionView {
  return {
    holder: snapshot.holder,
    assets: snapshot.reserves.map((r, i) => {
      const h = snapshot.holdings[i]!;
      return {
        asset: r.address,
        supplyBTokens: h.supply,
        supplyAtoms: supplyValue(h.supply, r.bRate),
        collateralBTokens: h.collateral,
        collateralAtoms: supplyValue(h.collateral, r.bRate),
        debtDTokens: h.debt,
        debtAtoms: debtValue(h.debt, r.dRate),
      };
    }),
    health: positionHealth(snapshot, snapshot.holdings, maxPriceAgeSecs).health,
    ledger: snapshot.ledger,
    ledgerTime: snapshot.ledgerTime,
    trust: TRUST,
  };
}
