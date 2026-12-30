/** Read-only Aquarius concentrated pool client. Nothing here signs, submits or mutates state. */
import { createHash } from "node:crypto";
import { Account, Address, Contract, Networks, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { Refusal, checkI128, TESTNET_PASSPHRASE } from "@sync-stellar/domain";
import {
  AQUARIUS_POOL, CODE_OWNER, CODE_TAG, CONCENTRATED_RELEASE_HASH, CONFIG_CONTRACT, CONFIG_WASM_HASH,
  DECIMALS, FEE_BPS, POOL_VERSION, RELEASE_NUMBER, SYMBOLS, TICK_SPACING, TOKEN0, TOKEN1,
} from "./pins.ts";

/** The subset of the RPC server this client uses, so tests can serve a recorded fixture. */
export type AquariusRpc = Pick<rpc.Server, "getNetwork" | "getContractData" | "getLatestLedger" | "simulateTransaction">;

export interface ReadOptions {
  /** Unix seconds; injectable for tests. */
  readonly now?: () => number;
}

export type Direction = "XLM_TO_USDC" | "USDC_TO_XLM";

export interface PoolSnapshot {
  readonly pool: string;
  readonly codeHash: string;
  readonly configContract: string;
  readonly configWasmHash: string;
  readonly release: number;
  readonly token0: string;
  readonly token1: string;
  readonly decimals0: number;
  readonly decimals1: number;
  readonly symbols: readonly [string, string];
  readonly poolType: "concentrated";
  readonly feeBps: number;
  readonly tickSpacing: number;
  readonly version: number;
  readonly sqrtPriceX96: bigint;
  readonly tick: number;
  readonly reserve0: bigint;
  readonly reserve1: bigint;
  readonly activeLiquidity: bigint;
  readonly totalShares: bigint;
  readonly killed: boolean;
  readonly emergencyMode: boolean;
  readonly ledger: number;
  /** Ledger close time, unix seconds. */
  readonly closeTime: bigint;
  /** Local wall clock when the read was made, unix seconds. */
  readonly observedTime: bigint;
  readonly digests: Readonly<Record<string, string>>;
}

export interface PoolQuote {
  readonly direction: Direction;
  readonly pool: string;
  readonly codeHash: string;
  readonly token0: string;
  readonly token1: string;
  readonly decimals0: number;
  readonly decimals1: number;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly inIndex: number;
  readonly outIndex: number;
  readonly amountIn: bigint;
  readonly amountOut: bigint;
  readonly reserve0: bigint;
  readonly reserve1: bigint;
  readonly reserveIn: bigint;
  readonly reserveOut: bigint;
  readonly activeLiquidity: bigint;
  readonly feeBps: number;
  readonly tickSpacing: number;
  readonly sqrtPriceX96: bigint;
  readonly tick: number;
  readonly ledger: number;
  readonly closeTime: bigint;
  readonly observedTime: bigint;
  /** sha256 of the XDR of the pool's estimate_swap return value. */
  readonly quoteDigest: string;
}

export interface DepthRequest {
  readonly direction: Direction;
  readonly amountIn: bigint;
}

export interface DepthQuote {
  readonly direction: Direction;
  readonly amountIn: bigint;
  readonly amountOut: bigint;
  /** Output at the pool's marginal price from slot0, before fee or price impact. */
  readonly marginalOut: bigint;
  /** Positive means worse than the marginal price, in basis points of marginalOut. */
  readonly impactBps: bigint;
  readonly ledger: number;
  readonly digest: string;
}

export interface PoolDepth {
  readonly snapshot: PoolSnapshot;
  readonly quotes: readonly DepthQuote[];
}

const READ_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const U32 = (value: number) => xdr.ScVal.scvU32(value);

/** Pool contract error codes we can name; anything else is SIMULATION_ERROR. */
const POOL_ERRORS: Readonly<Record<number, string>> = {
  510: "POOL_OVERFLOW",
  2007: "POOL_INDEX_INVALID",
  2009: "POOL_INDEX_INVALID",
  2018: "POOL_AMOUNT_INVALID",
  2121: "INSUFFICIENT_LIQUIDITY",
};

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0]!.slice(0, 200);
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function digestOf(scval: xdr.ScVal): string {
  return createHash("sha256").update(scval.toXDR()).digest("hex");
}

function directionOf(direction: Direction): { inIndex: 0 | 1; outIndex: 0 | 1; tokenIn: string; tokenOut: string } {
  if (direction === "XLM_TO_USDC") return { inIndex: 1, outIndex: 0, tokenIn: TOKEN1, tokenOut: TOKEN0 };
  if (direction === "USDC_TO_XLM") return { inIndex: 0, outIndex: 1, tokenIn: TOKEN0, tokenOut: TOKEN1 };
  throw new Refusal("DIRECTION_INVALID", { direction: String(direction) });
}

function checkDirection(direction: unknown): Direction {
  if (direction !== "XLM_TO_USDC" && direction !== "USDC_TO_XLM") {
    throw new Refusal("DIRECTION_INVALID", { direction: String(direction) });
  }
  return direction;
}

function checkAmount(amountIn: unknown): bigint {
  if (typeof amountIn !== "bigint") throw new Refusal("AMOUNT_NOT_CANONICAL");
  if (amountIn === 0n) throw new Refusal("ZERO_AMOUNT");
  if (amountIn < 0n) throw new Refusal("AMOUNT_NEGATIVE");
  return checkI128(amountIn);
}

/** Read-only contract call by simulation. Every failure becomes a typed Refusal; nothing is read as zero. */
async function simulate(
  server: AquariusRpc,
  contract: string,
  fn: string,
  args: readonly xdr.ScVal[] = [],
): Promise<{ value: unknown; ledger: number; digest: string }> {
  const tx = new TransactionBuilder(new Account(READ_SOURCE, "0"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(new Contract(contract).call(fn, ...args))
    .setTimeout(0)
    .build();
  let response: Awaited<ReturnType<AquariusRpc["simulateTransaction"]>>;
  try {
    response = await server.simulateTransaction(tx);
  } catch (error) {
    throw new Refusal("READ_FAILED", { contract, fn, error: firstLine(error) });
  }
  if (rpc.Api.isSimulationRestore(response)) throw new Refusal("RESTORE_REQUIRED", { contract, fn });
  if (rpc.Api.isSimulationError(response)) {
    const text = String(response.error ?? "simulation error");
    const code = /Error\(Contract, #(\d+)\)/.exec(text)?.[1];
    if (code !== undefined) {
      const known = POOL_ERRORS[Number(code)];
      if (known) throw new Refusal(known, { contract, fn, errorCode: code });
      throw new Refusal("SIMULATION_ERROR", { contract, fn, errorCode: code });
    }
    throw new Refusal("SIMULATION_ERROR", { contract, fn, error: firstLine(text) });
  }
  const retval = response.result?.retval;
  if (!retval) throw new Refusal("READ_FAILED", { contract, fn, error: "no result" });
  return { value: scValToNative(retval), ledger: response.latestLedger, digest: digestOf(retval) };
}

async function readInstance(server: AquariusRpc, contract: string): Promise<xdr.ScContractInstance> {
  let entry: Awaited<ReturnType<AquariusRpc["getContractData"]>>;
  try {
    entry = await server.getContractData(contract, xdr.ScVal.scvLedgerKeyContractInstance(), rpc.Durability.Persistent);
  } catch (error) {
    throw new Refusal("READ_FAILED", { contract, fn: "instance", error: firstLine(error) });
  }
  const data = entry.val as Extract<xdr.LedgerEntryData, { type: "contractData" }> | undefined;
  if (!data || data.type !== "contractData" || data.contractData.val.type !== "scvContractInstance") {
    throw new Refusal("CONTRACT_NOT_FOUND", { contract });
  }
  return data.contractData.val.instance;
}

function assertCode(pool: xdr.ScContractInstance, config: xdr.ScContractInstance): void {
  if (pool.executable.type !== "contractExecutableExternalRef") {
    throw new Refusal("CODE_MISMATCH", { contract: AQUARIUS_POOL, reason: "executable_not_external_ref" });
  }
  const reference = pool.executable.externalRef;
  let owner: string;
  try {
    owner = Address.fromScAddress(reference.executableOwner).toString();
  } catch {
    throw new Refusal("CODE_MISMATCH", { contract: AQUARIUS_POOL, reason: "owner_unreadable" });
  }
  const tag = String(reference.tag);
  if (owner !== CODE_OWNER) throw new Refusal("CODE_MISMATCH", { contract: AQUARIUS_POOL, reason: "owner", actual: owner });
  if (tag !== CODE_TAG) throw new Refusal("CODE_MISMATCH", { contract: AQUARIUS_POOL, reason: "tag", actual: tag });
  if (config.executable.type !== "contractExecutableWasm") {
    throw new Refusal("CODE_MISMATCH", { contract: CONFIG_CONTRACT, reason: "config_not_wasm" });
  }
  const wasm = hex(config.executable.wasmHash.toXDR());
  if (wasm !== CONFIG_WASM_HASH) {
    throw new Refusal("CODE_MISMATCH", { contract: CONFIG_CONTRACT, reason: "config_wasm", actual: wasm });
  }
}

function assertRelease(active: unknown, pending: unknown): number {
  if (!Array.isArray(active) || active.length !== 2) throw new Refusal("CODE_MISMATCH", { reason: "release_shape" });
  const [number, hashes] = active as [unknown, unknown];
  if (typeof number !== "bigint" || number !== BigInt(RELEASE_NUMBER)) {
    throw new Refusal("CODE_MISMATCH", { reason: "release_number", actual: String(number) });
  }
  const concentrated = hashes && typeof hashes === "object" ? (hashes as Record<string, unknown>).Concentrated : undefined;
  if (!(concentrated instanceof Uint8Array)) throw new Refusal("CODE_MISMATCH", { reason: "release_map_missing" });
  const actual = hex(concentrated);
  if (actual !== CONCENTRATED_RELEASE_HASH) {
    throw new Refusal("CODE_MISMATCH", { reason: "release_hash", actual });
  }
  if (pending !== null && pending !== undefined) throw new Refusal("PENDING_RELEASE", { pool: AQUARIUS_POOL });
  return Number(number);
}

function asBigInt(value: unknown, fn: string): bigint {
  if (typeof value !== "bigint" || value < 0n) throw new Refusal("READ_FAILED", { contract: AQUARIUS_POOL, fn, error: "unexpected integer" });
  return value;
}

/** Verifies testnet, the pinned pool/code and token order/decimals, then reads the pool state. */
export async function readPool(server: AquariusRpc, options: ReadOptions = {}): Promise<PoolSnapshot> {
  const observedTime = BigInt((options.now ?? (() => Math.floor(Date.now() / 1000)))());
  if (observedTime <= 0n) throw new Refusal("CLOCK_INVALID");

  let network: Awaited<ReturnType<AquariusRpc["getNetwork"]>>;
  let latest: Awaited<ReturnType<AquariusRpc["getLatestLedger"]>>;
  let poolInstance: xdr.ScContractInstance;
  let configInstance: xdr.ScContractInstance;
  try {
    [network, latest, poolInstance, configInstance] = await Promise.all([
      server.getNetwork(),
      server.getLatestLedger(),
      readInstance(server, AQUARIUS_POOL),
      readInstance(server, CONFIG_CONTRACT),
    ]);
  } catch (error) {
    if (error instanceof Refusal) throw error;
    throw new Refusal("READ_FAILED", { step: "network_or_instance", error: firstLine(error) });
  }
  if (network.passphrase !== Networks.TESTNET || network.passphrase !== TESTNET_PASSPHRASE) {
    throw new Refusal("NETWORK_MISMATCH", { profile: "TESTNET" });
  }
  const closeTime = BigInt(latest.closeTime ?? 0);
  if (closeTime <= 0n) throw new Refusal("READ_FAILED", { contract: "ledger", fn: "getLatestLedger", error: "no close time" });
  assertCode(poolInstance, configInstance);

  const [active, pending, emergency, tokens, info, slot0, reserves, fee, liquidity, shares, killed, version, usdcDecimals, xlmDecimals, usdcSymbol, xlmSymbol] =
    await Promise.all([
      simulate(server, CONFIG_CONTRACT, "get_active_release"),
      simulate(server, CONFIG_CONTRACT, "get_pending_release"),
      simulate(server, CONFIG_CONTRACT, "get_emergency_mode"),
      simulate(server, AQUARIUS_POOL, "get_tokens"),
      simulate(server, AQUARIUS_POOL, "get_info"),
      simulate(server, AQUARIUS_POOL, "get_slot0"),
      simulate(server, AQUARIUS_POOL, "get_reserves"),
      simulate(server, AQUARIUS_POOL, "get_fee_fraction"),
      simulate(server, AQUARIUS_POOL, "get_active_liquidity"),
      simulate(server, AQUARIUS_POOL, "get_total_shares"),
      simulate(server, AQUARIUS_POOL, "get_is_killed_swap"),
      simulate(server, AQUARIUS_POOL, "version"),
      simulate(server, TOKEN0, "decimals"),
      simulate(server, TOKEN1, "decimals"),
      simulate(server, TOKEN0, "symbol"),
      simulate(server, TOKEN1, "symbol"),
    ]);

  const release = assertRelease(active.value, pending.value);
  if (typeof emergency.value !== "boolean") throw new Refusal("READ_FAILED", { contract: CONFIG_CONTRACT, fn: "get_emergency_mode", error: "unexpected shape" });

  const tokenList = tokens.value;
  if (!Array.isArray(tokenList) || tokenList.length !== 2 || typeof tokenList[0] !== "string" || typeof tokenList[1] !== "string") {
    throw new Refusal("READ_FAILED", { contract: AQUARIUS_POOL, fn: "get_tokens", error: "unexpected shape" });
  }
  if (tokenList[0] === TOKEN1 && tokenList[1] === TOKEN0) {
    throw new Refusal("TOKEN_ORDER_MISMATCH", { token0: tokenList[0], token1: tokenList[1] });
  }
  if (tokenList[0] !== TOKEN0 || tokenList[1] !== TOKEN1) {
    throw new Refusal("TOKEN_MISMATCH", { token0: tokenList[0], token1: tokenList[1] });
  }
  // Independent of the pinned addresses: a vector that reports token 0 after token 1 is refused.
  if (!(TOKEN0 < TOKEN1)) throw new Refusal("TOKEN_ORDER_MISMATCH", { token0: TOKEN0, token1: TOKEN1 });

  if (usdcDecimals.value !== DECIMALS[0] || xlmDecimals.value !== DECIMALS[1]) {
    throw new Refusal("TOKEN_DECIMALS_MISMATCH", {
      token0: String(usdcDecimals.value), token1: String(xlmDecimals.value),
    });
  }
  if (usdcSymbol.value !== SYMBOLS[0] || xlmSymbol.value !== SYMBOLS[1]) {
    throw new Refusal("TOKEN_MISMATCH", { symbol0: String(usdcSymbol.value), symbol1: String(xlmSymbol.value) });
  }

  const infoValue = info.value as { pool_type?: unknown; fee?: unknown; tick_spacing?: unknown } | null | undefined;
  if (infoValue?.pool_type !== "concentrated") throw new Refusal("POOL_MISMATCH", { reason: "pool_type", actual: String(infoValue?.pool_type) });
  const feeFraction = typeof fee.value === "number" || typeof fee.value === "bigint" ? Number(fee.value) : Number.NaN;
  if (infoValue.fee !== FEE_BPS || feeFraction !== FEE_BPS) {
    throw new Refusal("POOL_MISMATCH", { reason: "fee", actual: String(infoValue.fee), feeFraction: String(fee.value) });
  }
  if (infoValue.tick_spacing !== TICK_SPACING) throw new Refusal("POOL_MISMATCH", { reason: "tick_spacing", actual: String(infoValue.tick_spacing) });

  const slot = slot0.value as { sqrt_price_x96?: unknown; tick?: unknown } | null | undefined;
  if (typeof slot?.sqrt_price_x96 !== "bigint" || slot.sqrt_price_x96 <= 0n || typeof slot.tick !== "number" || !Number.isInteger(slot.tick)) {
    throw new Refusal("READ_FAILED", { contract: AQUARIUS_POOL, fn: "get_slot0", error: "unexpected shape" });
  }
  const reserveList = reserves.value;
  if (!Array.isArray(reserveList) || reserveList.length !== 2 || typeof reserveList[0] !== "bigint" || typeof reserveList[1] !== "bigint" || reserveList[0] < 0n || reserveList[1] < 0n) {
    throw new Refusal("READ_FAILED", { contract: AQUARIUS_POOL, fn: "get_reserves", error: "unexpected shape" });
  }
  if (typeof version.value !== "bigint" && typeof version.value !== "number") {
    throw new Refusal("READ_FAILED", { contract: AQUARIUS_POOL, fn: "version", error: "unexpected shape" });
  }
  const versionNumber = Number(version.value);
  if (!Number.isSafeInteger(versionNumber) || versionNumber !== POOL_VERSION) {
    throw new Refusal("POOL_MISMATCH", { reason: "version", actual: String(version.value) });
  }
  if (typeof killed.value !== "boolean") throw new Refusal("READ_FAILED", { contract: AQUARIUS_POOL, fn: "get_is_killed_swap", error: "unexpected shape" });

  const ledger = Math.max(latest.sequence, active.ledger, tokens.ledger, reserves.ledger, slot0.ledger, version.ledger);
  return Object.freeze({
    pool: AQUARIUS_POOL,
    codeHash: CONCENTRATED_RELEASE_HASH,
    configContract: CONFIG_CONTRACT,
    configWasmHash: CONFIG_WASM_HASH,
    release,
    token0: TOKEN0,
    token1: TOKEN1,
    decimals0: DECIMALS[0],
    decimals1: DECIMALS[1],
    symbols: [SYMBOLS[0], SYMBOLS[1]] as const,
    poolType: "concentrated" as const,
    feeBps: FEE_BPS,
    tickSpacing: TICK_SPACING,
    version: versionNumber,
    sqrtPriceX96: slot.sqrt_price_x96,
    tick: slot.tick,
    reserve0: reserveList[0],
    reserve1: reserveList[1],
    activeLiquidity: asBigInt(liquidity.value, "get_active_liquidity"),
    totalShares: asBigInt(shares.value, "get_total_shares"),
    killed: killed.value,
    emergencyMode: emergency.value,
    ledger,
    closeTime,
    observedTime,
    digests: Object.freeze({
      active_release: active.digest,
      pending_release: pending.digest,
      tokens: tokens.digest,
      info: info.digest,
      slot0: slot0.digest,
      reserves: reserves.digest,
      active_liquidity: liquidity.digest,
      total_shares: shares.digest,
      killed: killed.digest,
      version: version.digest,
    }),
  });
}

function estimateRead(server: AquariusRpc, direction: Direction, amountIn: bigint) {
  const side = directionOf(direction);
  return simulate(server, AQUARIUS_POOL, "estimate_swap", [
    U32(side.inIndex), U32(side.outIndex), nativeToScVal(amountIn, { type: "u128" }),
  ]);
}

/** The pool's answer, judged against the snapshot. A killed pool is said first, whatever the estimate answered. */
async function estimate(
  snapshot: PoolSnapshot,
  direction: Direction,
  amountIn: bigint,
  asked: () => Promise<Awaited<ReturnType<typeof simulate>>>,
): Promise<{ amountOut: bigint; ledger: number; digest: string }> {
  const side = directionOf(direction);
  if (snapshot.killed) throw new Refusal("POOL_KILLED", { pool: AQUARIUS_POOL });
  const read = await asked();
  if (typeof read.value !== "bigint" || read.value < 0n) {
    throw new Refusal("READ_FAILED", { contract: AQUARIUS_POOL, fn: "estimate_swap", error: "unexpected shape" });
  }
  if (read.value === 0n) throw new Refusal("INSUFFICIENT_LIQUIDITY", { pool: AQUARIUS_POOL, amountIn: amountIn.toString() });
  const reserveOut = side.outIndex === 0 ? snapshot.reserve0 : snapshot.reserve1;
  if (read.value >= reserveOut) throw new Refusal("INSUFFICIENT_LIQUIDITY", { pool: AQUARIUS_POOL, reason: "output_reaches_reserve" });
  return { amountOut: read.value, ledger: read.ledger, digest: read.digest };
}

/** Quotes an exact-input swap by simulating the pool's estimate_swap. */
export async function quoteSwap(
  server: AquariusRpc,
  direction: Direction,
  amountIn: bigint,
  options: ReadOptions = {},
): Promise<PoolQuote> {
  const checkedDirection = checkDirection(direction);
  const checkedAmount = checkAmount(amountIn);
  // Asked at once with the pool's state and judged only against it.
  const [pool, asked] = await Promise.allSettled([readPool(server, options), estimateRead(server, checkedDirection, checkedAmount)]);
  if (pool.status === "rejected") throw pool.reason;
  const snapshot = pool.value;
  const side = directionOf(checkedDirection);
  const estimated = await estimate(snapshot, checkedDirection, checkedAmount, async () => {
    if (asked.status === "rejected") throw asked.reason;
    return asked.value;
  });
  const reserveIn = side.inIndex === 0 ? snapshot.reserve0 : snapshot.reserve1;
  const reserveOut = side.outIndex === 0 ? snapshot.reserve0 : snapshot.reserve1;
  return Object.freeze({
    direction: checkedDirection,
    pool: snapshot.pool,
    codeHash: snapshot.codeHash,
    token0: snapshot.token0,
    token1: snapshot.token1,
    decimals0: snapshot.decimals0,
    decimals1: snapshot.decimals1,
    tokenIn: side.tokenIn,
    tokenOut: side.tokenOut,
    inIndex: side.inIndex,
    outIndex: side.outIndex,
    amountIn: checkedAmount,
    amountOut: estimated.amountOut,
    reserve0: snapshot.reserve0,
    reserve1: snapshot.reserve1,
    reserveIn,
    reserveOut,
    activeLiquidity: snapshot.activeLiquidity,
    feeBps: snapshot.feeBps,
    tickSpacing: snapshot.tickSpacing,
    sqrtPriceX96: snapshot.sqrtPriceX96,
    tick: snapshot.tick,
    ledger: Math.max(snapshot.ledger, estimated.ledger),
    closeTime: snapshot.closeTime,
    observedTime: snapshot.observedTime,
    quoteDigest: estimated.digest,
  });
}

const Q192 = 1n << 192n;

function marginalOutput(snapshot: PoolSnapshot, direction: Direction, amountIn: bigint): bigint {
  const square = snapshot.sqrtPriceX96 * snapshot.sqrtPriceX96;
  // Token 0 -> token 1: price(token1 per token0) = sqrtPriceX96^2 / 2^192. Both tokens have 7 decimals.
  return direction === "USDC_TO_XLM" ? (amountIn * square) / Q192 : (amountIn * Q192) / square;
}

/** Quotes a list of trades against one consistent pool snapshot and reports depth and impact. */
export async function readDepth(
  server: AquariusRpc,
  requests: readonly DepthRequest[],
  options: ReadOptions = {},
): Promise<PoolDepth> {
  const snapshot = await readPool(server, options);
  if (snapshot.killed) throw new Refusal("POOL_KILLED", { pool: AQUARIUS_POOL });
  const quotes = await Promise.all(requests.map(async (request): Promise<DepthQuote> => {
    const direction = checkDirection(request.direction);
    const amountIn = checkAmount(request.amountIn);
    const estimated = await estimate(snapshot, direction, amountIn, () => estimateRead(server, direction, amountIn));
    const marginalOut = marginalOutput(snapshot, direction, amountIn);
    const impactBps = marginalOut > 0n ? ((marginalOut - estimated.amountOut) * 10_000n) / marginalOut : 0n;
    return Object.freeze({
      direction,
      amountIn,
      amountOut: estimated.amountOut,
      marginalOut,
      impactBps,
      ledger: Math.max(snapshot.ledger, estimated.ledger),
      digest: estimated.digest,
    });
  }));
  return Object.freeze({ snapshot, quotes: Object.freeze(quotes) });
}
