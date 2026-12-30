/**
 * Read-only testnet Blend lending pool snapshot reader.
 * Anything that cannot be read or validated is returned as `null`, NEVER `0`.
 * Pure integer arithmetic matching plugins/blend/src/math.ts (organic supply APR, excluding BLND emissions).
 */
import { createHash } from "node:crypto";
import { Account, Address, Contract, Networks, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { BLEND_TESTNET_PIN, TESTNET_PASSPHRASE, TESTNET_RPC } from "./pins.ts";
import { latestLedgerTime } from "./reader.ts";
import { pinnedRpcServer, type RpcOptions } from "./rpc.ts";

export type TestnetPoolRpc = Pick<rpc.Server, "getNetwork" | "getContractData" | "getHealth" | "simulateTransaction">;

const SIMULATION_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const SCALAR_7 = 10_000_000n;
const SCALAR_12 = 1_000_000_000_000n;
const UTIL_95 = 9_500_000n;
/** Testnet ledgers only go down when the network is reset; a node may still answer a few ledgers behind. */
const RESET_DROP = 1_000n;
const BACKSTOP_MIN_PRODUCT = 10n ** 25n;

const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex");
const mulDivFloor = (a: bigint, b: bigint, d: bigint): bigint => (a * b) / d;
const mulDivCeil = (a: bigint, b: bigint, d: bigint): bigint => {
  const q = (a * b) / d;
  return (a * b) % d === 0n ? q : q + 1n;
};
const asBig = (v: unknown): bigint | null =>
  typeof v === "bigint" ? v : typeof v === "number" && Number.isSafeInteger(v) ? BigInt(v) : null;
const asNum = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isSafeInteger(v)) return v;
  if (typeof v === "bigint" && v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(v);
  return null;
};

export interface PoolSnapshotRow {
  readonly network: "TEST";
  readonly pool: string;
  readonly codeHash: string;
  readonly coin: string;
  readonly firstLedger: bigint;
  readonly ledger: bigint;
  readonly observedAt: Date; // ledger close time
  readonly status: number | null;
  readonly enabled: boolean | null;
  readonly bRate: bigint | null;
  readonly dRate: bigint | null;
  readonly bSupply: bigint | null;
  readonly dSupply: bigint | null;
  readonly irMod: bigint | null;
  readonly utilBps: number | null; // 0..10000
  /** Yearly supply rate at this fill, a fraction at 7 decimals (10,000,000 is 100%). Test pools pay under one bps. */
  readonly apr7: bigint | null;
  readonly freeAtoms: bigint | null;
  readonly cashAtoms: bigint | null;
  readonly backstopTokens: bigint | null;
  readonly backstopBlnd: bigint | null;
  readonly backstopUsdc: bigint | null;
  readonly backstopQ4wPct: bigint | null;
  readonly backstopOk: boolean | null;
  readonly badDebtAtoms: bigint | null;
  readonly rawHash: string;
}

export function createTestnetPoolRpc(url: string, options: RpcOptions = {}): TestnetPoolRpc {
  const full = pinnedRpcServer(url, new Set([new URL(TESTNET_RPC).hostname]), { ...options, allowLoopback: true });
  return {
    getNetwork: () => full.getNetwork(),
    getContractData: (c, k, d) => full.getContractData(c, k, d),
    getHealth: () => full.getHealth(),
    simulateTransaction: (tx) => full.simulateTransaction(tx),
  };
}

async function simTestnet(server: TestnetPoolRpc, contractId: string, method: string, args: xdr.ScVal[]): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(SIMULATION_SOURCE, "0"), {
    fee: "100",
    networkPassphrase: TESTNET_PASSPHRASE,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(0)
    .build();
  const r = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(r) || !r.result?.retval) {
    throw new Error(`SIM_FAILED:${method}`);
  }
  return scValToNative(r.result.retval);
}

async function wasmHashOf(server: TestnetPoolRpc, contractId: string): Promise<string> {
  const entry = await server.getContractData(contractId, xdr.ScVal.scvLedgerKeyContractInstance(), rpc.Durability.Persistent);
  const data = entry.val as Extract<xdr.LedgerEntryData, { type: "contractData" }>;
  const value = data.contractData.val;
  if (value.type !== "scvContractInstance" || value.instance.executable.type !== "contractExecutableWasm") {
    throw new Error("NOT_WASM_CONTRACT");
  }
  return toHex(value.instance.executable.wasmHash.toXDR());
}

/** Organic annual borrow rate (7 decimals) matching plugins/blend/src/math.ts. */
function borrowRate7(
  curve: { targetUtil: bigint; rBase: bigint; rOne: bigint; rTwo: bigint; rThree: bigint; irMod: bigint },
  util7: bigint,
): bigint | null {
  if (curve.targetUtil <= 0n || curve.targetUtil >= UTIL_95) return null;
  const mul = (a: bigint, b: bigint) => mulDivCeil(a, b, SCALAR_7);
  const div = (a: bigint, b: bigint) => mulDivCeil(a, SCALAR_7, b);
  if (util7 <= curve.targetUtil) return mul(mul(div(util7, curve.targetUtil), curve.rOne) + curve.rBase, curve.irMod);
  if (util7 <= UTIL_95) {
    return mul(mul(div(util7 - curve.targetUtil, UTIL_95 - curve.targetUtil), curve.rTwo) + curve.rOne + curve.rBase, curve.irMod);
  }
  return mul(div(util7 - UTIL_95, SCALAR_7 - UTIL_95), curve.rThree) + mul(curve.irMod, curve.rTwo + curve.rOne + curve.rBase);
}

/** The first ledger of the series this reading belongs to. A reset of the test network starts a new one. */
export function resolveSeriesFirstLedger(
  currentLedger: bigint,
  previous: { readonly firstLedger: bigint; readonly lastLedger: bigint } | null,
): bigint {
  if (!previous || currentLedger + RESET_DROP < previous.lastLedger) return currentLedger;
  return previous.firstLedger;
}

export interface ReserveNumbers {
  readonly bSupply: bigint;
  readonly dSupply: bigint;
  readonly bRate: bigint;
  readonly dRate: bigint;
}

export interface RateCurveNumbers {
  /** All 7 decimals. */
  readonly targetUtil: bigint;
  readonly rBase: bigint;
  readonly rOne: bigint;
  readonly rTwo: bigint;
  readonly rThree: bigint;
  readonly irMod: bigint;
}

/**
 * Fill, supply rate and the cash that can be taken out, rounded as the pool does. The same sums as
 * plugins/blend/src/math.ts, which this package leaves alone because loading it brings signing code; a test compares the two.
 */
export function poolFigures(
  r: ReserveNumbers, cash: bigint | null, curve: RateCurveNumbers | null, takeRate: bigint | null,
): { readonly utilBps: number; readonly apr7: bigint | null; readonly freeAtoms: bigint | null } {
  const supplied = mulDivFloor(r.bSupply, r.bRate, SCALAR_12);
  const owed = mulDivCeil(r.dSupply, r.dRate, SCALAR_12);
  const util7 = owed === 0n ? 0n : owed >= supplied ? SCALAR_7 : mulDivCeil(owed, SCALAR_7, supplied);

  let freeAtoms: bigint | null = null;
  if (cash !== null) {
    let free = supplied;
    if (owed > 0n) {
      const bKept = mulDivCeil(mulDivCeil(owed, SCALAR_7, SCALAR_7 - 1n), SCALAR_12, r.bRate);
      free = bKept >= r.bSupply ? 0n : mulDivFloor(r.bSupply - bKept, r.bRate, SCALAR_12);
    }
    freeAtoms = free < cash ? free : cash;
  }

  let apr7: bigint | null = null;
  if (curve && takeRate !== null && takeRate >= 0n && takeRate <= SCALAR_7) {
    const borrow = borrowRate7(curve, util7);
    if (borrow !== null) {
      const lent = owed > supplied ? supplied : owed;
      apr7 = supplied === 0n ? 0n : (borrow * lent * (SCALAR_7 - takeRate)) / (supplied * SCALAR_7);
    }
  }
  return { utilBps: Number(mulDivCeil(util7, 1n, 1_000n)), apr7, freeAtoms };
}

/** The pool's own minimum for its backstop: blnd^4 * usdc, in whole tokens, at least 100,000^5. */
export function backstopOk(blnd: bigint, usdc: bigint): boolean {
  return (blnd / SCALAR_7) ** 4n * (usdc / SCALAR_7) >= BACKSTOP_MIN_PRODUCT;
}

const nonNegative = (v: unknown): bigint | null => {
  const n = asBig(v);
  return n !== null && n >= 0n ? n : null;
};
const positive = (v: unknown): bigint | null => {
  const n = asBig(v);
  return n !== null && n > 0n ? n : null;
};

export async function readTestnetPoolSnapshots(
  server: TestnetPoolRpc,
  options: {
    readonly pool?: string;
    readonly backstop?: string;
    readonly coins?: readonly string[];
    /** By `codeHash:coin`: where each series stands, so this reading joins it or starts a new one. */
    readonly previous?: ReadonlyMap<string, { readonly firstLedger: bigint; readonly lastLedger: bigint }>;
  } = {},
): Promise<readonly PoolSnapshotRow[]> {
  const net = await server.getNetwork();
  if (net.passphrase !== TESTNET_PASSPHRASE || net.passphrase !== Networks.TESTNET) {
    throw new Error("TESTNET_REQUIRED");
  }
  const pool = options.pool ?? BLEND_TESTNET_PIN.pool;
  const backstop = options.backstop ?? BLEND_TESTNET_PIN.backstop;
  const coins = options.coins ?? BLEND_TESTNET_PIN.coins;

  const latest = await latestLedgerTime(server);
  const ledger = BigInt(latest.ledger);
  const observedAt = new Date(Number(latest.closeTime) * 1000);
  const codeHash = await wasmHashOf(server, pool);
  // Code Sync has not reviewed may mean anything by the same names, so nothing is read out of it.
  const reviewed = codeHash === BLEND_TESTNET_PIN.poolWasmHash;

  const config = reviewed
    ? await simTestnet(server, pool, "get_config", []).catch(() => null) as Record<string, unknown> | null
    : null;
  const rawStatus = config ? asNum(config["status"]) : null;
  const status = rawStatus !== null && rawStatus >= 0 && rawStatus <= 6 ? rawStatus : null;
  const takeRate = config ? asBig(config["bstop_rate"]) : null;

  // The backstop's withdrawal queue and the pool's bad debt have no reader in this repo, so both stay empty.
  let backstopTokens: bigint | null = null;
  let backstopBlnd: bigint | null = null;
  let backstopUsdc: bigint | null = null;
  if (reviewed) {
    try {
      if (await wasmHashOf(server, backstop) === BLEND_TESTNET_PIN.backstopWasmHash) {
        const data = await simTestnet(server, backstop, "pool_data", [nativeToScVal(Address.fromString(pool))]) as Record<string, unknown>;
        backstopTokens = nonNegative(data["tokens"]);
        backstopBlnd = nonNegative(data["blnd"]);
        backstopUsdc = nonNegative(data["usdc"]);
      }
    } catch {
      // Every backstop figure stays empty, never 0.
    }
  }

  const rows: PoolSnapshotRow[] = [];
  for (const coin of coins) {
    const address = nativeToScVal(Address.fromString(coin));
    const reserve = reviewed
      ? await simTestnet(server, pool, "get_reserve", [address]).catch(() => null) as {
        asset?: unknown; config?: Record<string, unknown>; data?: Record<string, unknown>;
      } | null
      : null;
    const cashAtoms = reviewed
      ? nonNegative(await simTestnet(server, coin, "balance", [nativeToScVal(Address.fromString(pool))]).catch(() => null))
      : null;

    const own = reserve?.asset === coin ? reserve : null;
    const c = own?.config;
    const d = own?.data;
    const enabled = c && typeof c["enabled"] === "boolean" ? c["enabled"] : null;
    const bRate = positive(d?.["b_rate"]);
    const dRate = positive(d?.["d_rate"]);
    const bSupply = nonNegative(d?.["b_supply"]);
    const dSupply = nonNegative(d?.["d_supply"]);
    const irMod = nonNegative(d?.["ir_mod"]);

    let figures: { readonly utilBps: number; readonly apr7: bigint | null; readonly freeAtoms: bigint | null } | null = null;
    if (bRate !== null && dRate !== null && bSupply !== null && dSupply !== null) {
      const [targetUtil, rBase, rOne, rTwo, rThree] = ["util", "r_base", "r_one", "r_two", "r_three"].map((k) => asBig(c?.[k]));
      const curve = targetUtil != null && rBase != null && rOne != null && rTwo != null && rThree != null && irMod !== null
        ? { targetUtil, rBase, rOne, rTwo, rThree, irMod }
        : null;
      figures = poolFigures({ bSupply, dSupply, bRate, dRate }, cashAtoms, curve, takeRate);
    }

    const read = {
      status, enabled, bRate, dRate, bSupply, dSupply, irMod,
      utilBps: figures?.utilBps ?? null, apr7: figures?.apr7 ?? null, freeAtoms: figures?.freeAtoms ?? null, cashAtoms,
      backstopTokens, backstopBlnd, backstopUsdc, backstopQ4wPct: null,
      backstopOk: backstopBlnd !== null && backstopUsdc !== null ? backstopOk(backstopBlnd, backstopUsdc) : null,
      badDebtAtoms: null,
    };
    rows.push({
      network: "TEST", pool, codeHash, coin,
      firstLedger: resolveSeriesFirstLedger(ledger, options.previous?.get(`${codeHash}:${coin}`) ?? null),
      ledger, observedAt, ...read,
      rawHash: sha256Hex(JSON.stringify(
        { pool, codeHash, coin, ledger, ...read }, (_key, v: unknown) => (typeof v === "bigint" ? v.toString() : v))),
    });
  }
  return rows;
}
