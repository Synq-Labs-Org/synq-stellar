// Read plumbing shared by the oracle adapters. plugins/oracle-reflector and plugins/oracle-chainlink keep
// identical copies because a plugin may not import another plugin.
import { Account, Contract, Networks, TransactionBuilder, hash, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";

export type OracleRpc = Pick<rpc.Server, "getNetwork" | "getContractData" | "getLatestLedger" | "simulateTransaction">;

export type FailureStatus = "MISSING" | "STALE" | "INVALID";

export interface PriceOk {
  readonly status: "OK";
  readonly source: string;
  readonly pair: string;
  /** Positive integer price as a decimal string; the real value is atoms / 10^decimals. */
  readonly atoms: string;
  readonly decimals: number;
  /** Ledger the price simulation ran against. */
  readonly ledger: number;
  /** Feed timestamp, unix seconds. */
  readonly feedTime: number;
  /** Local wall clock when the read was made, unix seconds. */
  readonly observedTime: number;
  readonly ageSeconds: number;
  /** sha256 (hex) of the XDR of the contract's return value. */
  readonly rawDigest: string;
  readonly roundId?: string;
}

/** A failed read carries no price, so it cannot be mistaken for zero or used by accident. */
export interface PriceFailure {
  readonly status: FailureStatus;
  readonly source: string;
  readonly pair: string;
  readonly reason: string;
  readonly observedTime: number;
  readonly ledger?: number;
  readonly feedTime?: number;
  readonly ageSeconds?: number;
}

export type PriceResult = PriceOk | PriceFailure;

export interface ReadOptions {
  /** Unix seconds; injectable for tests. */
  readonly now?: () => number;
}

export class ReadFailure extends Error {
  readonly status: FailureStatus;
  readonly ledger: number | undefined;
  constructor(status: FailureStatus, reason: string, ledger?: number) {
    super(reason);
    this.status = status;
    this.ledger = ledger;
  }
}

/** Feed timestamps further than this ahead of both clocks are rejected. */
export const MAX_FUTURE_SKEW_SECONDS = 60;

const SIMULATION_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

async function rpcCall<T>(what: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const message = (error as { message?: unknown } | null)?.message ?? error;
    throw new ReadFailure("MISSING", `RPC_ERROR ${what}: ${String(message).split("\n")[0]}`);
  }
}

export async function assertTestnet(server: OracleRpc): Promise<void> {
  const network = await rpcCall("getNetwork", () => server.getNetwork());
  if (network.passphrase !== Networks.TESTNET) throw new ReadFailure("INVALID", "NETWORK_MISMATCH");
}

/** Checks the on-ledger executable hash of a contract and returns its instance storage. */
export async function verifyContract(
  server: OracleRpc,
  contractId: string,
  wasmHash: string,
): Promise<ReadonlyMap<string, unknown>> {
  const entry = await rpcCall(`instance ${contractId}`, () =>
    server.getContractData(contractId, xdr.ScVal.scvLedgerKeyContractInstance(), rpc.Durability.Persistent),
  );
  const data = entry.val as Extract<xdr.LedgerEntryData, { type: "contractData" }>;
  const value = data.contractData.val;
  if (value.type !== "scvContractInstance" || value.instance.executable.type !== "contractExecutableWasm") {
    throw new ReadFailure("INVALID", `NOT_A_WASM_CONTRACT ${contractId}`);
  }
  const actual = toHex(value.instance.executable.wasmHash.toXDR());
  if (actual !== wasmHash) throw new ReadFailure("INVALID", `WASM_HASH_MISMATCH ${contractId} has ${actual}`);
  return new Map((value.instance.storage ?? []).map((e) => [String(scValToNative(e.key)), scValToNative(e.val)]));
}

export interface Simulated {
  readonly value: unknown;
  readonly digest: string;
  readonly ledger: number;
}

/** Read-only contract call by simulation; nothing is signed or submitted. */
export async function simulate(
  server: OracleRpc,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  contractErrors: Readonly<Record<number, readonly [FailureStatus, string]>> = {},
): Promise<Simulated> {
  const tx = new TransactionBuilder(new Account(SIMULATION_SOURCE, "0"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(0)
    .build();
  const response = await rpcCall(method, () => server.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(response)) {
    const code = /Error\(Contract, #(\d+)\)/.exec(response.error)?.[1];
    const known = code === undefined ? undefined : contractErrors[Number(code)];
    if (known) throw new ReadFailure(known[0], known[1], response.latestLedger);
    const first = response.error.split("\n")[0];
    throw new ReadFailure("INVALID", `SIMULATION_ERROR ${method}: ${first}`, response.latestLedger);
  }
  const retval = response.result?.retval;
  if (!retval) throw new ReadFailure("MISSING", `NO_RESULT ${method}`, response.latestLedger);
  return { value: scValToNative(retval), digest: toHex(hash(retval.toXDR())), ledger: response.latestLedger };
}

export async function ledgerCloseTime(server: OracleRpc): Promise<number> {
  const latest = await rpcCall("getLatestLedger", () => server.getLatestLedger());
  const closeTime = Number(latest.closeTime);
  if (!Number.isSafeInteger(closeTime) || closeTime <= 0) throw new ReadFailure("MISSING", "NO_LEDGER_CLOSE_TIME");
  return closeTime;
}

export interface RawPrice {
  readonly price: unknown;
  readonly timestamp: unknown;
  readonly roundId?: unknown;
}

/** Applies the value and freshness rules to a decoded oracle record. */
export function judge(
  raw: RawPrice,
  context: {
    source: string;
    pair: string;
    decimals: number;
    maxAgeSeconds: number;
    observedTime: number;
    closeTime: number;
    ledger: number;
    digest: string;
  },
): PriceResult {
  const { source, pair, observedTime, ledger } = context;
  const fail = (status: FailureStatus, reason: string, extra: Partial<PriceFailure> = {}): PriceFailure => ({
    status, source, pair, reason, observedTime, ledger, ...extra,
  });
  if (!Number.isSafeInteger(context.maxAgeSeconds) || context.maxAgeSeconds <= 0) return fail("INVALID", "BAD_MAX_AGE");
  if (typeof raw.price !== "bigint" || typeof raw.timestamp !== "bigint") return fail("INVALID", "UNEXPECTED_SHAPE");
  if (raw.price <= 0n) return fail("INVALID", "NON_POSITIVE_PRICE");
  const feedTime = Number(raw.timestamp);
  if (!Number.isSafeInteger(feedTime) || feedTime <= 0) return fail("INVALID", "BAD_TIMESTAMP");
  // Take the later clock, so a lagging RPC node or a slow local clock cannot make an old price look fresh.
  const now = Math.max(context.closeTime, observedTime);
  // A contract cannot hold a record from after the ledger it was read from.
  if (feedTime > context.closeTime + MAX_FUTURE_SKEW_SECONDS) {
    return fail("INVALID", "FUTURE_TIMESTAMP", { feedTime });
  }
  const ageSeconds = Math.max(0, now - feedTime);
  if (ageSeconds > context.maxAgeSeconds) return fail("STALE", "MAX_AGE_EXCEEDED", { feedTime, ageSeconds });
  return {
    status: "OK",
    source,
    pair,
    atoms: raw.price.toString(),
    decimals: context.decimals,
    ledger,
    feedTime,
    observedTime,
    ageSeconds,
    rawDigest: context.digest,
    ...(typeof raw.roundId === "bigint" ? { roundId: raw.roundId.toString() } : {}),
  };
}

/** Runs a read and turns every failure, expected or not, into a typed result. */
export async function guarded(
  source: string,
  pair: string,
  options: ReadOptions,
  read: (observedTime: number) => Promise<PriceResult>,
): Promise<PriceResult> {
  const observedTime = (options.now ?? (() => Math.floor(Date.now() / 1000)))();
  try {
    return await read(observedTime);
  } catch (error) {
    const known = error instanceof ReadFailure;
    return {
      status: known ? error.status : "INVALID",
      source,
      pair,
      reason: known ? error.message : `UNEXPECTED ${String((error as Error).message).split("\n")[0]}`,
      observedTime,
      ...(known && error.ledger !== undefined ? { ledger: error.ledger } : {}),
    };
  }
}
