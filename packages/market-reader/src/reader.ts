/**
 * Read-only mainnet Soroban RPC reader.
 * Strictly simulates and reads ledger state; holds no key, cannot sign, cannot send.
 * Two independent RPCs must agree on network, ledger window, feedTime, atoms, and decimals.
 */
import { createHash } from "node:crypto";
import { Account, Address, Contract, Networks, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  MAINNET_PASSPHRASE, MAINNET_RPC_HOSTS, REDSTONE_SEP40_MAINNET, REFLECTOR_MAINNET,
  type ChainlinkFeedPin, type MainnetDataClass, type RedStoneFeedPin,
} from "./pins.ts";
import { MAX_FUTURE_SKEW_SECS, type FeedReading, type FeedSourceName } from "./join.ts";
import { pinnedRpcServer, type RpcOptions } from "./rpc.ts";

/** Strictly read-only subset of rpc.Server. Submitting transactions is intentionally omitted. */
export type MainnetRpc = Pick<rpc.Server, "getNetwork" | "getContractData" | "getHealth" | "simulateTransaction">;

export const MAX_RPC_LEDGER_SKEW_SECS = 60n;

/** All-zero public account used solely as simulation source. No private key exists for it. */
const SIMULATION_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export type ReadOutcome =
  | { readonly status: "OK"; readonly evidence: MainnetDataClass; readonly reading: FeedReading }
  | { readonly status: "MISSING" | "STALE" | "INVALID"; readonly evidence: MainnetDataClass; readonly source: FeedSourceName; readonly reason: string; readonly ledger?: number };

export interface TwoRpcOutcome {
  readonly status: "OK" | "RPC_DISAGREE" | "RPC_LAGGING" | "MISSING" | "INVALID";
  readonly evidence: MainnetDataClass;
  readonly rpcLabel: string;
  readonly reading?: FeedReading;
  readonly reason?: string;
}

class MainnetReadError extends Error {
  readonly status: "MISSING" | "STALE" | "INVALID";
  readonly ledger: number | undefined;
  constructor(status: "MISSING" | "STALE" | "INVALID", reason: string, ledger?: number) {
    super(reason);
    this.status = status;
    this.ledger = ledger;
  }
}

const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const sha256Hex = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

async function callRpc<T>(label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const msg = String((error as { message?: unknown })?.message ?? error).split("\n")[0];
    throw new MainnetReadError("MISSING", `RPC_ERROR ${label}: ${msg}`);
  }
}

export function createMainnetRpc(url: string, options: RpcOptions = {}): MainnetRpc {
  const full = pinnedRpcServer(url, MAINNET_RPC_HOSTS, options);
  return {
    getNetwork: () => full.getNetwork(),
    getContractData: (c, k, d) => full.getContractData(c, k, d),
    getHealth: () => full.getHealth(),
    simulateTransaction: (tx) => full.simulateTransaction(tx),
  };
}

export async function assertMainnet(server: MainnetRpc): Promise<void> {
  const net = await callRpc("getNetwork", () => server.getNetwork());
  if (net.passphrase !== MAINNET_PASSPHRASE || net.passphrase !== Networks.PUBLIC) {
    throw new MainnetReadError("INVALID", "NETWORK_MISMATCH");
  }
}

export async function verifyWasmContract(
  server: MainnetRpc,
  contractId: string,
  expectedWasmHash: string,
): Promise<ReadonlyMap<string, unknown>> {
  const entry = await callRpc(`instance:${contractId}`, () =>
    server.getContractData(contractId, xdr.ScVal.scvLedgerKeyContractInstance(), rpc.Durability.Persistent),
  );
  const data = entry.val as Extract<xdr.LedgerEntryData, { type: "contractData" }>;
  const value = data.contractData.val;
  if (value.type !== "scvContractInstance" || value.instance.executable.type !== "contractExecutableWasm") {
    throw new MainnetReadError("INVALID", `NOT_WASM_CONTRACT:${contractId}`);
  }
  const actual = toHex(value.instance.executable.wasmHash.toXDR());
  if (actual !== expectedWasmHash) {
    throw new MainnetReadError("INVALID", `WASM_HASH_MISMATCH:${contractId}`);
  }
  return new Map((value.instance.storage ?? []).map((e) => [String(scValToNative(e.key)), scValToNative(e.val)]));
}

export async function simulateRead(
  server: MainnetRpc,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  passphrase: string = Networks.PUBLIC,
): Promise<{ value: unknown; rawHash: string; ledger: number }> {
  const tx = new TransactionBuilder(new Account(SIMULATION_SOURCE, "0"), {
    fee: "100",
    networkPassphrase: passphrase,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(0)
    .build();
  const response = await callRpc(`sim:${method}`, () => server.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(response)) {
    throw new MainnetReadError("INVALID", `SIM_ERROR:${method}`, response.latestLedger);
  }
  const retval = response.result?.retval;
  if (!retval) throw new MainnetReadError("MISSING", `NO_RESULT:${method}`, response.latestLedger);
  return {
    value: scValToNative(retval),
    rawHash: sha256Hex(retval.toXDR()),
    ledger: response.latestLedger,
  };
}

/** The newest ledger and when it closed, from the node's short health answer (the ledger itself is megabytes). */
export async function latestLedgerTime(server: Pick<MainnetRpc, "getHealth">): Promise<{ ledger: number; closeTime: bigint }> {
  const health = await callRpc("getHealth", () => server.getHealth()) as {
    status?: unknown; latestLedger?: unknown; latestLedgerCloseTime?: unknown;
  };
  if (health.status !== "healthy") throw new MainnetReadError("MISSING", "RPC_UNHEALTHY");
  const { latestLedger: ledger, latestLedgerCloseTime: closed } = health;
  if (typeof ledger !== "number" || !Number.isSafeInteger(ledger) || ledger <= 0
    || typeof closed !== "string" || !/^[1-9]\d{0,11}$/.test(closed)) {
    throw new MainnetReadError("MISSING", "BAD_LEDGER_CLOSE_TIME");
  }
  return { ledger, closeTime: BigInt(closed) };
}

function validateReading(
  source: FeedSourceName,
  price: unknown,
  feedTimeRaw: unknown,
  decimals: number,
  maxAgeSeconds: number,
  ledgerInfo: { ledger: number; closeTime: bigint },
  rawHash: string,
): ReadOutcome {
  if (typeof price !== "bigint" || typeof feedTimeRaw !== "bigint") {
    return { status: "INVALID", evidence: "MAINNET_READ", source, reason: "UNEXPECTED_SHAPE", ledger: ledgerInfo.ledger };
  }
  if (price <= 0n) {
    return { status: "INVALID", evidence: "MAINNET_READ", source, reason: "NON_POSITIVE_PRICE", ledger: ledgerInfo.ledger };
  }
  if (feedTimeRaw <= 0n) {
    return { status: "INVALID", evidence: "MAINNET_READ", source, reason: "BAD_TIMESTAMP", ledger: ledgerInfo.ledger };
  }
  if (feedTimeRaw > ledgerInfo.closeTime + MAX_FUTURE_SKEW_SECS) {
    return { status: "INVALID", evidence: "MAINNET_READ", source, reason: "FUTURE_TIMESTAMP", ledger: ledgerInfo.ledger };
  }
  const age = ledgerInfo.closeTime > feedTimeRaw ? ledgerInfo.closeTime - feedTimeRaw : 0n;
  if (age > BigInt(maxAgeSeconds)) {
    return { status: "STALE", evidence: "MAINNET_READ", source, reason: "MAX_AGE_EXCEEDED", ledger: ledgerInfo.ledger };
  }
  return {
    status: "OK",
    evidence: "MAINNET_READ",
    reading: { source, atoms: price, decimals, feedTime: feedTimeRaw, ledgerTime: ledgerInfo.closeTime, ledger: ledgerInfo.ledger, rawHash },
  };
}

async function wrapRead(source: FeedSourceName, fn: () => Promise<ReadOutcome>): Promise<ReadOutcome> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof MainnetReadError) {
      return {
        status: error.status,
        evidence: "MAINNET_READ",
        source,
        reason: error.message,
        ...(error.ledger !== undefined ? { ledger: error.ledger } : {}),
      };
    }
    return { status: "INVALID", evidence: "MAINNET_READ", source, reason: `UNEXPECTED:${String((error as Error)?.message ?? error).split("\n")[0]}` };
  }
}

export function readReflectorMainnet(server: MainnetRpc, symbol: "XLM" | "USDC" | "BTC" | "ETH"): Promise<ReadOutcome> {
  return wrapRead("REFLECTOR", async () => {
    await assertMainnet(server);
    await verifyWasmContract(server, REFLECTOR_MAINNET.contractId, REFLECTOR_MAINNET.wasmHash);
    const [base, decimals, resolution] = await Promise.all([
      simulateRead(server, REFLECTOR_MAINNET.contractId, "base", []),
      simulateRead(server, REFLECTOR_MAINNET.contractId, "decimals", []),
      simulateRead(server, REFLECTOR_MAINNET.contractId, "resolution", []),
    ]);
    if (!Array.isArray(base.value) || base.value[0] !== "Other" || base.value[1] !== "USD") {
      throw new MainnetReadError("INVALID", "BASE_ASSET_MISMATCH");
    }
    if (decimals.value !== REFLECTOR_MAINNET.decimals) {
      throw new MainnetReadError("INVALID", "DECIMALS_MISMATCH");
    }
    if (resolution.value !== REFLECTOR_MAINNET.resolutionSeconds) {
      throw new MainnetReadError("INVALID", "RESOLUTION_MISMATCH");
    }
    const ledgerInfo = await latestLedgerTime(server);
    const assetArg = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol(symbol)]);
    const last = await simulateRead(server, REFLECTOR_MAINNET.contractId, "lastprice", [assetArg]);
    if (last.value === null || last.value === undefined) throw new MainnetReadError("MISSING", "NO_PRICE", last.ledger);
    const rec = last.value as { price?: unknown; timestamp?: unknown };
    return validateReading(
      "REFLECTOR", rec.price, rec.timestamp, REFLECTOR_MAINNET.decimals, REFLECTOR_MAINNET.maxAgeSeconds,
      { ledger: last.ledger, closeTime: ledgerInfo.closeTime }, last.rawHash,
    );
  });
}

export function readRedStoneSep40Mainnet(server: MainnetRpc, stellarContract: string): Promise<ReadOutcome> {
  return wrapRead("REDSTONE", async () => {
    await assertMainnet(server);
    await verifyWasmContract(server, REDSTONE_SEP40_MAINNET.contractId, REDSTONE_SEP40_MAINNET.wasmHash);
    const [base, decimals] = await Promise.all([
      simulateRead(server, REDSTONE_SEP40_MAINNET.contractId, "base", []),
      simulateRead(server, REDSTONE_SEP40_MAINNET.contractId, "decimals", []),
    ]);
    if (!Array.isArray(base.value) || base.value[0] !== "Other" || base.value[1] !== "USD") {
      throw new MainnetReadError("INVALID", "BASE_ASSET_MISMATCH");
    }
    if (decimals.value !== REDSTONE_SEP40_MAINNET.decimals) {
      throw new MainnetReadError("INVALID", "DECIMALS_MISMATCH");
    }
    const ledgerInfo = await latestLedgerTime(server);
    const assetArg = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Stellar"), nativeToScVal(Address.fromString(stellarContract))]);
    const last = await simulateRead(server, REDSTONE_SEP40_MAINNET.contractId, "lastprice", [assetArg]);
    if (last.value === null || last.value === undefined) throw new MainnetReadError("MISSING", "NO_PRICE", last.ledger);
    const rec = last.value as { price?: unknown; timestamp?: unknown };
    return validateReading(
      "REDSTONE", rec.price, rec.timestamp, REDSTONE_SEP40_MAINNET.decimals, REDSTONE_SEP40_MAINNET.maxAgeSeconds,
      { ledger: last.ledger, closeTime: ledgerInfo.closeTime }, last.rawHash,
    );
  });
}

export function readRedStoneFeedMainnet(server: MainnetRpc, pin: RedStoneFeedPin): Promise<ReadOutcome> {
  return wrapRead("REDSTONE", async () => {
    await assertMainnet(server);
    const storage = await verifyWasmContract(server, pin.contractId, pin.wasmHash);
    if (storage.get("AdapterAddress") !== pin.adapterId) throw new MainnetReadError("INVALID", "ADAPTER_MISMATCH");
    await verifyWasmContract(server, pin.adapterId, pin.adapterWasmHash);
    const decimals = await simulateRead(server, pin.contractId, "decimals", []);
    if (decimals.value !== BigInt(pin.decimals) && decimals.value !== pin.decimals) {
      throw new MainnetReadError("INVALID", "DECIMALS_MISMATCH");
    }
    const ledgerInfo = await latestLedgerTime(server);
    const out = await simulateRead(server, pin.contractId, "read_price_and_timestamp", []);
    if (!Array.isArray(out.value) || out.value.length !== 2) {
      throw new MainnetReadError("INVALID", "UNEXPECTED_SHAPE", out.ledger);
    }
    const [price, tsMs] = out.value as [unknown, unknown];
    const tsSecs = typeof tsMs === "bigint" ? tsMs / 1000n : null;
    return validateReading(
      "REDSTONE", price, tsSecs, pin.decimals, pin.maxAgeSeconds,
      { ledger: out.ledger, closeTime: ledgerInfo.closeTime }, out.rawHash,
    );
  });
}

export function readChainlinkMainnet(server: MainnetRpc, pin: ChainlinkFeedPin): Promise<ReadOutcome> {
  return wrapRead("CHAINLINK", async () => {
    await assertMainnet(server);
    const storage = await verifyWasmContract(server, pin.proxyId, pin.proxyWasmHash);
    if (storage.get("Cache") !== pin.cacheId) throw new MainnetReadError("INVALID", "CACHE_ADDRESS_MISMATCH");
    await verifyWasmContract(server, pin.cacheId, pin.cacheWasmHash);

    const id = xdr.ScVal.scvBytes(Buffer.from(pin.feedId, "hex"));
    const [desc, decimals] = await Promise.all([
      simulateRead(server, pin.proxyId, "description", [id]),
      simulateRead(server, pin.proxyId, "decimals", [id]),
    ]);
    if (desc.value !== pin.pair) throw new MainnetReadError("INVALID", "DESCRIPTION_MISMATCH");
    if (decimals.value !== pin.decimals) throw new MainnetReadError("INVALID", "DECIMALS_MISMATCH");
    const ledgerInfo = await latestLedgerTime(server);
    const round = await simulateRead(server, pin.proxyId, "latest_round", [id, nativeToScVal(pin.decimals, { type: "u32" })]);
    const rec = (round.value ?? {}) as { answer?: unknown; timestamp?: unknown };
    return validateReading(
      "CHAINLINK", rec.answer, rec.timestamp, pin.decimals, pin.maxAgeSeconds,
      { ledger: round.ledger, closeTime: ledgerInfo.closeTime }, round.rawHash,
    );
  });
}

/**
 * Reads the same feed from two independent mainnet RPCs and requires agreement:
 * - Both RPC ledger times must be within MAX_RPC_LEDGER_SKEW_SECS (60 s).
 * - Both must return OK for the same feedTime with identical atoms and decimals.
 */
export async function readAgreedFromTwoRpcs(
  rpcA: { readonly label: string; readonly server: MainnetRpc },
  rpcB: { readonly label: string; readonly server: MainnetRpc },
  readOne: (server: MainnetRpc) => Promise<ReadOutcome>,
): Promise<TwoRpcOutcome> {
  const rpcLabel = [rpcA.label, rpcB.label].sort().join("+");
  const [a, b] = await Promise.all([readOne(rpcA.server), readOne(rpcB.server)]);
  const refused = (o: Exclude<ReadOutcome, { status: "OK" }>): TwoRpcOutcome => ({
    status: o.status === "MISSING" || o.status === "STALE" ? "MISSING" : "INVALID",
    evidence: "MAINNET_READ", rpcLabel, reason: o.reason,
  });
  if (a.status !== "OK") return refused(a);
  if (b.status !== "OK") return refused(b);
  const skew = a.reading.ledgerTime > b.reading.ledgerTime
    ? a.reading.ledgerTime - b.reading.ledgerTime
    : b.reading.ledgerTime - a.reading.ledgerTime;
  if (skew > MAX_RPC_LEDGER_SKEW_SECS) {
    return { status: "RPC_LAGGING", evidence: "MAINNET_READ", rpcLabel, reason: "LEDGER_SKEW_EXCEEDED" };
  }
  if (a.reading.feedTime !== b.reading.feedTime) {
    return { status: "RPC_DISAGREE", evidence: "MAINNET_READ", rpcLabel, reason: "FEED_TIME_MISMATCH" };
  }
  if (a.reading.atoms !== b.reading.atoms || a.reading.decimals !== b.reading.decimals) {
    return { status: "RPC_DISAGREE", evidence: "MAINNET_READ", rpcLabel, reason: "VALUE_MISMATCH" };
  }
  return {
    status: "OK",
    evidence: "MAINNET_READ",
    rpcLabel,
    reading: a.reading.ledgerTime >= b.reading.ledgerTime ? a.reading : b.reading,
  };
}
