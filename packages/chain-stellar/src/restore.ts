/**
 * Entries the ledger has archived (docs/EXITS.md, "Archived entries"). A call restores what it lists by itself, and the
 * simulation fills that list in: the transaction only costs more. Two cases need a restore of its own first: a node that
 * answers with a restore preamble, and a call whose restores do not fit in one transaction. A restore needs no signature
 * but the fee payer's, and restoring a live entry changes nothing.
 */
import { Account, Operation, rpc, SorobanDataBuilder, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import type { RpcPort } from "./client.ts";
import { readLimits, type Limits } from "./estimate.ts";

/**
 * What a way out may spend on waking entries, beside its usual ceiling and on each restore of its own: 1.5 XLM. Restoring
 * a passkey account's four entries cost about 0.06 XLM on testnet (30 December 2026).
 */
export const RESTORE_FEE_STROOPS = 15_000_000n;

/** What a stored ledger entry takes beside its value. */
const ENTRY_OVERHEAD_BYTES = 128;

/** The keys a transaction's data says are archived, to be restored before the call runs. */
export function archivedKeys(data: xdr.SorobanTransactionData): xdr.LedgerKey[] {
  if (data.ext.type !== "resourceExt") return [];
  return [...data.ext.resourceExt.archivedSorobanEntries].flatMap((i) => data.resources.footprint.readWrite[i] ?? []);
}

export const restoresEntries = (tx: Transaction): boolean => {
  const envelope = tx.toEnvelope();
  const data = envelope.type === "envelopeTypeTx" && envelope.v1.tx.ext.type === "sorobanData" ? envelope.v1.tx.ext.sorobanData : null;
  return data !== null && archivedKeys(data).length > 0;
};

/** The limits, or null if the node does not give them: the call is then sent as simulated. */
const limitsOrNull = (server: RpcPort): Promise<Limits | null> => readLimits(server).catch(() => null);

/**
 * The keys that must be restored by a transaction of their own before this simulated call can be sent: none, when the
 * call restores what it needs itself.
 */
export async function restoreFirst(server: RpcPort, simulation: rpc.Api.SimulateTransactionSuccessResponse): Promise<xdr.LedgerKey[]> {
  if (rpc.Api.isSimulationRestore(simulation)) return [...simulation.restorePreamble.transactionData.build().resources.footprint.readWrite];
  let data: xdr.SorobanTransactionData;
  try {
    data = simulation.transactionData.build();
  } catch {
    return [];
  }
  const keys = archivedKeys(data);
  if (!keys.length) return [];
  const limits = await limitsOrNull(server);
  if (!limits) return [];
  const { footprint, instructions, diskReadBytes, writeBytes } = data.resources;
  const fits = instructions <= limits.instructions && diskReadBytes <= limits.diskReadBytes && writeBytes <= limits.writeBytes
    && footprint.readWrite.length <= limits.writeEntries && footprint.readOnly.length + footprint.readWrite.length <= limits.footprintEntries;
  return fits ? [] : keys;
}

/** Those of `keys` the ledger holds archived now. A live one needs nothing, and nothing may be charged for it. */
export async function stillArchived(server: RpcPort, keys: readonly xdr.LedgerKey[]): Promise<xdr.LedgerKey[]> {
  if (!keys.length) return [];
  const found = await server.getLedgerEntries(...keys);
  const asleep = new Set(found.entries.filter((e) => e.liveUntilLedgerSeq !== undefined && e.liveUntilLedgerSeq < found.latestLedger).map((e) => e.key!.toXdr("base64")));
  return keys.filter((k) => asleep.has(k.toXdr("base64")));
}

/** What restoring `keys` alone would declare and cost, from a simulation that needs only an account that exists. */
export async function restoreCost(server: RpcPort, source: string, passphrase: string, keys: readonly xdr.LedgerKey[]): Promise<{ readBytes: number; writeBytes: number; fee: bigint }> {
  const account = await server.getAccount(source);
  const tx = new TransactionBuilder(new Account(source, account.sequenceNumber()), { fee: "100", networkPassphrase: passphrase })
    .addOperation(Operation.restoreFootprint({})).setSorobanData(new SorobanDataBuilder().setReadWrite([...keys]).build()).setTimeout(60).build();
  const simulated = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(simulated)) throw new Refusal("SIMULATION_FAILED", { call: "restore" });
  const { resources } = simulated.transactionData.build();
  return { readBytes: resources.diskReadBytes, writeBytes: resources.writeBytes, fee: BigInt(simulated.minResourceFee) };
}

/**
 * The same call, also restoring `extra`, entries it need not touch: one transaction, so what the call does (a member
 * paying for the restore) and the restore stand or fall together. Proven on testnet, 30 December 2026. The room added is
 * twice the restore's own, as a first try with exactly its own figures ran out (RESOURCE_LIMIT_EXCEEDED).
 */
export async function withRestore(server: RpcPort, tx: Transaction, source: string, passphrase: string, extra: readonly xdr.LedgerKey[]): Promise<Transaction> {
  const envelope = tx.toEnvelope();
  if (envelope.type !== "envelopeTypeTx" || envelope.v1.tx.ext.type !== "sorobanData") throw new Refusal("SIMULATION_FAILED", { call: "restore" });
  const data = envelope.v1.tx.ext.sorobanData;
  const footprint = data.resources.footprint;
  const present = new Set([...footprint.readOnly, ...footprint.readWrite].map((k) => k.toXdr("base64")));
  const added = extra.filter((k) => !present.has(k.toXdr("base64")));
  if (!added.length) return tx;
  const cost = await restoreCost(server, source, passphrase, added);
  const readWrite = [...footprint.readWrite, ...added];
  const marked = [...(data.ext.type === "resourceExt" ? data.ext.resourceExt.archivedSorobanEntries : []), ...added.map((_, i) => footprint.readWrite.length + i)];
  const room = new SorobanDataBuilder(data).setReadWrite(readWrite)
    .setResources(data.resources.instructions + 2_000_000, data.resources.diskReadBytes + 2 * cost.readBytes + 1000, data.resources.writeBytes + 2 * cost.writeBytes + 1000).build();
  const fee = data.resourceFee + cost.fee + 100_000n;
  const merged = new xdr.SorobanTransactionData({ resources: room.resources, resourceFee: fee, ext: xdr.SorobanTransactionDataExt.resourceExt(new xdr.SorobanResourcesExtV0({ archivedSorobanEntries: marked })) });
  const inclusion = BigInt(tx.fee) - data.resourceFee;
  return TransactionBuilder.cloneFrom(tx, { fee: inclusion.toString(), sorobanData: merged, networkPassphrase: passphrase }).build();
}

/** The keys in groups that one restore transaction each can carry. */
export async function restoreBatches(server: RpcPort, keys: readonly xdr.LedgerKey[]): Promise<xdr.LedgerKey[][]> {
  const limits = await limitsOrNull(server);
  const found = await server.getLedgerEntries(...keys);
  const sizes = new Map(found.entries.map((e) => [e.key?.toXdr("base64"), e.val.toXdr().length + ENTRY_OVERHEAD_BYTES]));
  const maxBytes = limits ? Math.floor(Math.min(limits.writeBytes, limits.diskReadBytes) * 0.9) : Infinity;
  const maxEntries = limits ? Math.min(limits.writeEntries, limits.diskReadEntries, limits.footprintEntries) : 50;
  const batches: xdr.LedgerKey[][] = [];
  let used = 0;
  for (const key of keys) {
    const size = sizes.get(key.toXdr("base64")) ?? ENTRY_OVERHEAD_BYTES;
    const last = batches.at(-1);
    if (last && last.length < maxEntries && used + size <= maxBytes) {
      last.push(key);
      used += size;
    } else {
      batches.push([key]);
      used = size;
    }
  }
  return batches;
}

/** An unsigned restore of one batch, with the node's resources and fee. Refused above `maxFee`. */
export async function restoreTransaction(server: RpcPort, input: {
  source: string; sequence: string; passphrase: string; keys: readonly xdr.LedgerKey[]; maxFee: bigint;
  timebounds: { minTime: number; maxTime: number };
}): Promise<Transaction> {
  const tx = new TransactionBuilder(new Account(input.source, input.sequence), {
    fee: "1000", networkPassphrase: input.passphrase, timebounds: input.timebounds,
    sorobanData: new SorobanDataBuilder().setReadWrite([...input.keys]).build(),
  }).addOperation(Operation.restoreFootprint({})).build();
  const simulation = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(simulation)) throw new Refusal("RESTORE_REQUIRED", { error: "the restore could not be simulated" });
  const built = rpc.assembleTransaction(tx, simulation).build();
  if (BigInt(built.fee) > input.maxFee) throw new Refusal("FEE_CAP_EXCEEDED", { feeStroops: built.fee });
  return built;
}
