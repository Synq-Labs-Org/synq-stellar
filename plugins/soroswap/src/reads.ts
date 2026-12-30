/** Typed testnet reads. Every failure is a Refusal; nothing is ever read as zero. */
import { Address, Contract, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { readContract, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { checkDivergence, lowerRate, type Rate } from "./math.ts";
import { CHAINLINK, MAX_DIVERGENCE_BPS, REFLECTOR, type Pinned, type Route } from "./pins.ts";

export const MAX_FUTURE_SKEW_SECS = 60n;

export interface Pool {
  readonly reserveBase: bigint;
  readonly reserveReceipt: bigint;
  readonly ledger: number;
}

export interface PriceRound {
  readonly source: "reflector" | "chainlink";
  readonly asset: "base" | "receipt";
  readonly price: bigint;
  readonly timestamp: bigint;
  readonly ledger: number;
}

export interface OracleRate extends Rate {
  readonly rounds: readonly PriceRound[];
  readonly ledgerTime: bigint;
}

async function codeHash(client: ChainClient, address: string): Promise<string> {
  const server = await client.rpc();
  const key = new Contract(address).getFootprint();
  const { entries } = await server.getLedgerEntries(key);
  const data = entries[0]?.val as Extract<xdr.LedgerEntryData, { type: "contractData" }> | undefined;
  const value = data?.contractData.val;
  if (value?.type !== "scvContractInstance" || value.instance.executable.type !== "contractExecutableWasm") {
    throw new Refusal("CODE_UNREADABLE", { contract: address });
  }
  return Buffer.from(value.instance.executable.wasmHash.toXDR()).toString("hex");
}

export async function assertCode(client: ChainClient, pins: readonly Pinned[]): Promise<void> {
  await Promise.all(pins.map(async (p) => {
    const actual = await codeHash(client, p.address);
    if (actual !== p.wasmHash) throw new Refusal("CODE_MISMATCH", { contract: p.address, actual });
  }));
}

const address = (a: string) => nativeToScVal(Address.fromString(a));

/** Checks the pinned code and route, then reads the reserves. Reserves quote; they never value. */
export async function readPool(client: ChainClient, route: Route): Promise<Pool> {
  await assertCode(client, [route.router, route.factory, route.pair]);
  const [factory, pair, token0, reserves] = await Promise.all([
    readContract(client, route.router.address, "get_factory"),
    readContract(client, route.router.address, "router_pair_for", [address(route.base), address(route.receipt)]),
    readContract(client, route.pair.address, "token_0"),
    readContract(client, route.pair.address, "get_reserves"),
  ]);
  if (factory.value !== route.factory.address || pair.value !== route.pair.address) throw new Refusal("ROUTE_MISMATCH");
  const value = reserves.value;
  if (!Array.isArray(value) || typeof value[0] !== "bigint" || typeof value[1] !== "bigint") {
    throw new Refusal("READ_FAILED", { contract: route.pair.address, fn: "get_reserves", error: "unexpected shape" });
  }
  const baseFirst = token0.value === route.base;
  if (!baseFirst && token0.value !== route.receipt) throw new Refusal("ROUTE_MISMATCH");
  return { reserveBase: value[baseFirst ? 0 : 1], reserveReceipt: value[baseFirst ? 1 : 0], ledger: reserves.ledger };
}

function checkRound(round: PriceRound, ledgerTime: bigint, maxAge: bigint): PriceRound {
  const detail = { source: round.source, asset: round.asset };
  if (round.price <= 0n || round.timestamp > ledgerTime + MAX_FUTURE_SKEW_SECS) throw new Refusal("PRICE_INVALID", detail);
  if (ledgerTime - round.timestamp > maxAge) throw new Refusal("PRICE_STALE", detail);
  return round;
}

async function reflector(client: ChainClient, asset: "base" | "receipt"): Promise<PriceRound> {
  const symbol = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol(REFLECTOR[asset])]);
  const read = await readContract(client, REFLECTOR.address, "lastprice", [symbol]);
  const v = read.value as { price?: unknown; timestamp?: unknown } | null | undefined;
  if (typeof v?.price !== "bigint" || typeof v.timestamp !== "bigint") throw new Refusal("PRICE_MISSING", { source: "reflector", asset });
  return { source: "reflector", asset, price: v.price, timestamp: v.timestamp, ledger: read.ledger };
}

async function chainlink(client: ChainClient, asset: "base" | "receipt"): Promise<PriceRound> {
  const read = await readContract(client, CHAINLINK.address, "latest_round", [
    xdr.ScVal.scvBytes(Buffer.from(CHAINLINK[asset], "hex")), nativeToScVal(CHAINLINK.decimals, { type: "u32" }),
  ]);
  const v = read.value as { answer?: unknown; timestamp?: unknown } | null | undefined;
  if (typeof v?.answer !== "bigint" || typeof v.timestamp !== "bigint") throw new Refusal("PRICE_MISSING", { source: "chainlink", asset });
  return { source: "chainlink", asset, price: v.answer, timestamp: v.timestamp, ledger: read.ledger };
}

async function ledgerTime(server: { getLatestLedger(): Promise<rpc.Api.GetLatestLedgerResponse> }): Promise<bigint> {
  const latest = await server.getLatestLedger();
  const time = BigInt(latest.closeTime);
  if (time <= 0n) throw new Refusal("READ_FAILED", { contract: "ledger", fn: "getLatestLedger", error: "no close time" });
  return time;
}

/** The rate the venue will use: both feeds fresh, positive and in agreement; the lower one wins. */
export async function readRate(client: ChainClient): Promise<OracleRate> {
  await assertCode(client, [REFLECTOR, CHAINLINK]);
  const [rb, rr, cb, cr] = await Promise.all([
    reflector(client, "base"), reflector(client, "receipt"), chainlink(client, "base"), chainlink(client, "receipt"),
  ]);
  const time = await ledgerTime(await client.rpc());
  checkRound(rb, time, REFLECTOR.maxAgeSecs);
  checkRound(rr, time, REFLECTOR.maxAgeSecs);
  checkRound(cb, time, CHAINLINK.maxAgeSecs);
  checkRound(cr, time, CHAINLINK.maxAgeSecs);
  const a: Rate = { num: rr.price, den: rb.price };
  const b: Rate = { num: cr.price, den: cb.price };
  checkDivergence(a, b, BigInt(MAX_DIVERGENCE_BPS));
  return { ...lowerRate(a, b), rounds: [rb, rr, cb, cr], ledgerTime: time };
}
