import { Account, Contract, Operation, rpc, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { ledgersFor, Refusal } from "@sync-stellar/domain";
import { movesOf } from "./amounts.ts";
import type { ChainClient, RpcPort } from "./client.ts";
import { together } from "./frugal.ts";
import { ledgerFailureCode, safeDiagnostic } from "./diagnostic.ts";
import {
  assertDeployedCode, checkAuth, estimateRequest, fromWire, isBudgetRefusal, prepare as prepareFromEstimate, unsignedAuth, type Estimator,
} from "./estimate.ts";
import { widenSimulation } from "./footprint.ts";
import { ledgerMs } from "./ledger-time.ts";
import { archivedKeys, stillArchived, withRestore, restoreBatches, restoreFirst, restoresEntries, restoreTransaction } from "./restore.ts";
import { assertExactAuth, credentialsOf, decodeAuth, stableJson, toWire, type ExpectedAuth, type Invocation, type WireAuth } from "./invocation.ts";
import type { AuthSigner, EnvelopeSigner } from "./signer.ts";
import type { ExecutionRecord, ExecutionState, ExecutionStore, Reservation } from "./states.ts";
import { beforeSend, closeUnsent, isRequestKind, minTimeOf } from "./unsent.ts";

export interface ActionRequest {
  readonly actionKey: string;
  readonly kind: string;
  readonly groupId?: string;
  readonly planId?: string;
  /** Transaction source and fee account (G address). */
  readonly source: string;
  readonly call: Omit<Invocation, "sub">;
  /** The complete expected authorization: every entry, with its whole tree. */
  readonly auth: readonly ExpectedAuth[];
  /** Entries already signed by their owners (sponsored flow). */
  readonly presignedAuth?: readonly string[];
  readonly maxFeeStroops: bigint;
  /**
   * For a way out: it may cost more, but is never refused because entries were archived. The ceiling is raised by this much
   * for a transaction that restores them, and a restore that needs a transaction of its own is sent, each up to this fee.
   */
  readonly restoreFeeStroops?: bigint;
  /** Our fee payer pays no restore for this call: one that needs it is refused RESTORE_NEEDED, with the keys kept. */
  readonly memberRestores?: boolean;
  /**
   * The call pays for restoring these keys (base64), which it takes along: `paidStroops` is what it pays us, and the
   * envelope never bids more. Where none of them is archived any more it is refused, so that nobody pays twice.
   */
  readonly wake?: { readonly keys: readonly string[]; readonly paidStroops: bigint };
  readonly ttlSeconds?: number;
}

/** Used only for a call the RPC cannot simulate for its own budget (see {@link isBudgetRefusal}). */
export interface LocalEstimate {
  readonly estimator: Estimator;
  /** The code hash this contract is meant to run, or undefined if it is not one the caller knows. */
  readonly wasmHashOf: (contract: string) => string | undefined | Promise<string | undefined>;
  /** What such a transaction offers: the RPC gives no minimum. Over the request's ceiling it is refused. */
  readonly resourceFeeStroops: bigint;
  readonly inclusionFeeStroops: bigint;
}

export type Checkpoint = "before_sign" | "after_persist" | "after_send" | "after_confirm";

export interface PipelineDeps {
  readonly client: ChainClient;
  readonly store: ExecutionStore;
  readonly envelopeSigner: EnvelopeSigner;
  readonly authSigners?: readonly AuthSigner[];
  readonly localEstimate?: LocalEstimate;
  /** Asked before the estimator runs, outside the source's lane. Throws to refuse; what it returns is called afterwards. */
  readonly admitEstimate?: (request: ActionRequest) => Promise<() => void>;
  readonly reservation?: (feeStroops: bigint) => Reservation;
  /**
   * Proves the effect on chain. Without it a row stays CONFIRMED and is never claimed RECONCILED. Null where the row is
   * another's to judge: pipelines that share a source also look up each other's sends.
   */
  readonly verifyEffect?: (record: ExecutionRecord, receipt?: rpc.Api.GetSuccessfulTransactionResponse) => Promise<{ ok: boolean; effect: Record<string, unknown> } | null>;
  readonly poll?: { attempts: number; intervalMs: number };
  /** Fault injection: a throw here behaves like the process dying at that point. */
  readonly checkpoint?: (point: Checkpoint) => void;
}

const ORDER: Partial<Record<ExecutionState, number>> = { PROPOSED: 0, VALIDATED: 1, RESERVED: 2, SIMULATED: 3 };
const BASE_FEE = "1000";
const RESIMULATIONS = 2;
const LEDGER_POLLS = 15;
/** Kept beyond a signature's wanted life, for ledgers that close late. */
const SIGNATURE_MARGIN_SECONDS = 60;
/** The longest wait between two looks for something the next ledger will bring. */
const LOOK_MS = 500;
/** Seconds of the time bound that must be left once an estimate is in. */
const SEND_MARGIN = 10;

type Simulation = rpc.Api.SimulateTransactionSuccessResponse;

/** A restore of its own has to come first. Nothing of the call has been sent. */
class NeedsRestore extends Error {
  readonly keys: xdr.LedgerKey[];
  constructor(keys: xdr.LedgerKey[]) {
    super("RESTORE_REQUIRED");
    this.keys = keys;
  }
}

/** The fee ceiling for this transaction. */
const ceiling = (tx: Transaction, request: ActionRequest) =>
  request.wake ? request.wake.paidStroops : request.maxFeeStroops + (restoresEntries(tx) ? request.restoreFeeStroops ?? 0n : 0n);

/**
 * No estimate this time. Nothing was sent and the row is left as it was, so the same request may run again, as after an
 * RPC outage. Deliberately not a Refusal, which callers take as final.
 */
export class EstimateUnavailable extends Error {
  readonly code: string;
  readonly detail: Record<string, string>;
  constructor(code: string, detail: Record<string, string> = {}) {
    super(code);
    this.name = "EstimateUnavailable";
    this.code = code;
    this.detail = detail;
  }
}
const UNAVAILABLE = ["ESTIMATOR_TIMEOUT", "ESTIMATOR_FAILED", "ESTIMATE_TOO_LATE"];

/** Leaves the lane: the estimate takes long, and others must not wait for it. */
class NeedsEstimate extends Error {
  readonly estimator: Estimator;
  readonly auth: xdr.SorobanAuthorizationEntry[];
  readonly deadline: number;
  constructor(estimator: Estimator, auth: xdr.SorobanAuthorizationEntry[], deadline: number) {
    super("NEEDS_ESTIMATE");
    this.estimator = estimator;
    this.auth = auth;
    this.deadline = deadline;
  }
}
/** What the second pass through the lane is given: the signed entries, the first pass's deadline and the answer. */
interface Supplied { readonly auth: xdr.SorobanAuthorizationEntry[]; readonly deadline: number; readonly estimator: Estimator }

export function createPipeline(deps: PipelineDeps) {
  const { client, store } = deps;
  const passphrase = client.network.passphrase;
  const hit = (point: Checkpoint) => deps.checkpoint?.(point);
  /**
   * How long to wait between two looks, and how many looks make up the same total patience as `count` looks `intervalMs`
   * apart. A ledger closes every few seconds; a long wait between looks is time the person spends for nothing.
   */
  const looks = (count: number, intervalMs: number) => {
    const wait = Math.min(intervalMs, LOOK_MS);
    return { wait, count: wait > 0 ? Math.ceil((count * intervalMs) / wait) : count };
  };
  const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

  async function run(request: ActionRequest): Promise<ExecutionRecord> {
    await client.rpc();
    if (request.source !== deps.envelopeSigner.publicKey) throw new Refusal("SOURCE_SIGNER_MISMATCH");
    const expected = {
      source: request.source,
      call: toWire({ contract: request.call.contract, fn: request.call.fn, args: request.call.args }),
      auth: request.auth.map((a) => ({ address: a.address, invocation: toWire(a.invocation) })),
    };
    const record = await store.open({
      actionKey: request.actionKey, kind: request.kind, expected,
      ...(request.groupId === undefined ? {} : { groupId: request.groupId }),
      ...(request.planId === undefined ? {} : { planId: request.planId }),
    });
    const { source, call, auth } = record.expected;
    if (stableJson({ source, call, auth }) !== stableJson(expected)) throw new Refusal("ACTION_KEY_CONFLICT", { actionKey: request.actionKey });
    const inLane = (supplied?: Supplied) => store.withLane(request.source, async () => advance(await store.get(record.id), request, expected.auth, supplied));
    try {
      return await inLane();
    } catch (error) {
      if (!(error instanceof NeedsEstimate)) throw error;
      // Whatever happened to the row meanwhile is read again in the lane: a row that moved on is never prepared again.
      return inLane(await estimateOutsideLane(request, error));
    }
  }

  async function estimateOutsideLane(request: ActionRequest, { estimator, auth, deadline }: NeedsEstimate): Promise<Supplied> {
    const release = await deps.admitEstimate?.(request);
    let answer: Estimator;
    try {
      const estimate = await estimator(estimateRequest(client.network.rpcUrl, passphrase, request.source, request.call, auth));
      answer = async () => estimate;
    } catch (error) {
      const failure = error instanceof Refusal ? error : new Refusal("ESTIMATOR_FAILED");
      if (UNAVAILABLE.includes(failure.code)) throw new EstimateUnavailable(failure.code, failure.detail);
      answer = () => Promise.reject(failure);
    } finally {
      release?.();
    }
    return { auth, deadline, estimator: answer };
  }

  async function advance(record: ExecutionRecord, request: ActionRequest, expected: WireAuth[], supplied?: Supplied): Promise<ExecutionRecord> {
    switch (record.state) {
      case "PROPOSED": case "VALIDATED": case "RESERVED": case "SIMULATED": return prepare(record, request, expected, supplied);
      case "SIGNED_PERSISTED": return submit(record, request);
      case "SUBMITTED": case "UNKNOWN": return resolve(record);
      case "CONFIRMED": return confirmed(record);
      default: return record;
    }
  }

  /** Nothing has been sent in these states, so preparing again from scratch is safe. */
  async function prepare(start: ExecutionRecord, request: ActionRequest, expected: WireAuth[], supplied?: Supplied, restored = false): Promise<ExecutionRecord> {
    for (const other of await store.listUnresolved(request.source)) {
      // Bytes persisted but never sent still hold this sequence number. A request's are closed, never sent by another
      // one; a worker's are sent (or closed as expired) first.
      if (other.state === "SIGNED_PERSISTED" && isRequestKind(other)) {
        await closeUnsent(store, other);
        continue;
      }
      const sent = other.state === "SIGNED_PERSISTED" ? await submit(other) : other;
      if (sent.state !== "SUBMITTED" && sent.state !== "UNKNOWN") continue;
      const { record: resolved, pastBound } = await lookup(sent);
      // Past its time bound it can no longer be included, so it holds no sequence number. Its own outcome may stay UNKNOWN.
      // The node that could not find it must itself be past the bound: one that lags can still prove the outcome later.
      if ((resolved.state === "UNKNOWN" || resolved.state === "SUBMITTED") && !pastBound) {
        throw new Refusal("SEQUENCE_LANE_BUSY", { executionId: other.id });
      }
    }
    let record = start;
    const step = async (to: ExecutionState) => {
      if (ORDER[record.state]! < ORDER[to]!) record = await store.transition(record.id, record.version, to);
    };
    const reject = (code: string, detail: Record<string, unknown> = {}) =>
      store.transition(record.id, record.version, "REJECTED", { denialCode: code, effect: detail });

    try {
      await step("VALIDATED");
      await step("RESERVED");
      const server = await client.rpc();
      const [account, latest] = await together([server.getAccount(request.source), server.getLatestLedger()]);
      const now = Number(latest.closeTime);
      const ttl = request.ttlSeconds ?? 120;
      // An estimate made between two passes does not move the deadline.
      const maxTime = supplied?.deadline ?? now + ttl;
      const sequence = account.sequenceNumber();
      const minTime = minTimeOf(record, now);
      const build = (auth: xdr.SorobanAuthorizationEntry[]) =>
        new TransactionBuilder(new Account(request.source, sequence), { fee: BASE_FEE, networkPassphrase: passphrase, timebounds: { minTime, maxTime } })
          .addOperation(Operation.invokeContractFunction({ contract: request.call.contract, function: request.call.fn, args: [...request.call.args], auth }))
          .build();

      let auth = (request.presignedAuth ?? []).map((a) => xdr.SorobanAuthorizationEntry.fromXdr(a, "base64"));
      // null throughout: the RPC could not simulate for its budget, and only a local estimate can take its place.
      let simulation: Simulation | null = null;
      let mode: "record" | "enforce" = "enforce";
      if (request.presignedAuth !== undefined) {
        assertExactAuth(auth, expected, request.source);
        // Signed by their owners with an expiry that passes: no later attempt can use them.
        if (auth.some((entry) => (credentialsOf(entry)?.signatureExpirationLedger ?? Infinity) <= latest.sequence)) throw new Refusal("AUTH_EXPIRED");
      }
      if (supplied) {
        if (now > supplied.deadline - SEND_MARGIN) throw new Refusal("ESTIMATE_TOO_LATE");
        auth = supplied.auth;
      } else if (request.presignedAuth !== undefined) {
        hit("before_sign");
        simulation = await simulate(server, build(auth), mode);
      } else {
        mode = "record";
        simulation = await simulate(server, build([]), mode);
        let recorded = simulation?.result?.auth ?? [];
        if (simulation) assertExactAuth(recorded, expected, request.source);
        else {
          // Nothing is asked of a signer unless an estimate can follow.
          await estimatorFor(server, request);
          recorded = unsignedAuth(expected, request.source);
        }
        hit("before_sign");
        const validUntilLedger = (simulation?.latestLedger ?? latest.sequence) + ledgersFor(ttl + SIGNATURE_MARGIN_SECONDS, await ledgerMs(client));
        auth = [];
        for (const entry of recorded) auth.push(await signEntry(entry, request.source, validUntilLedger));
        // Signature verification costs resources, so measure again with the signed entries.
        if (simulation && auth.some((entry) => credentialsOf(entry) !== null)) {
          mode = "enforce";
          simulation = await simulate(server, build(auth), mode);
        }
      }
      // The RPC records only for a transaction that carries no entries yet.
      if (simulation) simulation = await afterLastWrite(server, build(auth), auth.length ? "enforce" : mode, simulation);

      let unsigned: Transaction;
      let simulatedLedger: number;
      if (simulation) {
        unsigned = await assemble(server, build(auth), simulation, request);
        simulatedLedger = simulation.latestLedger;
      } else {
        const local = await estimatorFor(server, request);
        const signers = expected.map((a) => ({ address: a.address, call: fromWire(a.invocation) }));
        if (!supplied) {
          // The estimator is given only a call its signers really signed.
          checkAuth(auth, signers, (await server.getLatestLedger()).sequence, request.source);
          throw new NeedsEstimate(local.estimator, auth, maxTime);
        }
        const built = await prepareFromEstimate({
          server, rpcUrl: client.network.rpcUrl, passphrase, estimator: supplied.estimator, wasmHash: local.wasmHash,
          source: request.source, sequence, call: request.call, auth, sourceAuth: true, signers,
          resourceFee: local.resourceFeeStroops, inclusionFee: local.inclusionFeeStroops, maxFee: request.maxFeeStroops,
          timebounds: { minTime, maxTime },
        });
        if (Number((await server.getLatestLedger()).closeTime) > maxTime - SEND_MARGIN) throw new Refusal("ESTIMATE_TOO_LATE");
        unsigned = built.tx;
        simulatedLedger = built.estimate.ledger;
      }
      if (request.wake) {
        const asleep = await stillArchived(server, request.wake.keys.map((k) => xdr.LedgerKey.fromXdr(k, "base64")));
        if (!asleep.length) return reject("NOTHING_TO_WAKE");
        unsigned = await withRestore(server, unsigned, request.source, passphrase, asleep);
      } else if (request.memberRestores && restoresEntries(unsigned)) {
        const data = unsigned.toEnvelope();
        const keys = data.type === "envelopeTypeTx" && data.v1.tx.ext.type === "sorobanData" ? archivedKeys(data.v1.tx.ext.sorobanData) : [];
        return reject("RESTORE_NEEDED", { keys: keys.map((k) => k.toXdr("base64")) });
      }
      assertEnvelope(unsigned, request, auth);
      const fee = BigInt(unsigned.fee);
      if (fee > ceiling(unsigned, request)) return reject("FEE_CAP_EXCEEDED", { feeStroops: fee.toString() });

      record = await store.transition(record.id, record.version, "SIMULATED", {
        effect: { simulatedLedger, maxFeeStroops: fee.toString() },
        ...(deps.reservation ? { reservation: deps.reservation(fee) } : {}),
      });

      const signature = await deps.envelopeSigner.signEnvelope(unsigned.toXdr(), passphrase);
      unsigned.addSignature(deps.envelopeSigner.publicKey, Buffer.from(signature).toString("base64"));
      record = await store.transition(record.id, record.version, "SIGNED_PERSISTED", {
        txHash: Buffer.from(unsigned.hash()).toString("hex"), signedXdr: unsigned.toXdr(), validUntil: maxTime,
      });
    } catch (error) {
      if (error instanceof NeedsRestore) {
        if (request.memberRestores) return reject("RESTORE_NEEDED", { keys: error.keys.map((k) => k.toXdr("base64")) });
        // Only for a way out, and only once: a second time would mean the restore did not do what it says.
        if (request.restoreFeeStroops === undefined || restored) return reject("RESTORE_REQUIRED");
        try {
          await restore(record, request, error.keys);
        } catch (failed) {
          if (failed instanceof Refusal) return reject(failed.code, failed.detail);
          throw failed;
        }
        return prepare(await store.get(record.id), request, expected, supplied, true);
      }
      // A Refusal is a decision; anything else (provider or database fault) leaves the row resumable.
      if (error instanceof Refusal && UNAVAILABLE.includes(error.code)) throw new EstimateUnavailable(error.code, error.detail);
      if (error instanceof Refusal && error.code !== "STALE_EXECUTION" && error.code !== "ILLEGAL_TRANSITION") return reject(error.code, error.detail);
      throw error;
    }
    hit("after_persist");
    return submit(record, request);
  }

  /**
   * Restores archived entries in transactions of their own, under this action's lane. Each is stored before it is sent and
   * followed by its hash like any other. One whose outcome is not known leaves the action resumable: asked again, the
   * simulation shows what is still archived, and the lane is not used again until the earlier restore cannot land.
   */
  async function restore(record: ExecutionRecord, request: ActionRequest, keys: xdr.LedgerKey[]): Promise<void> {
    const server = await client.rpc();
    for (const batch of await restoreBatches(server, keys)) {
      let row: ExecutionRecord | undefined;
      for (let attempt = 0; attempt < 8 && row?.state !== "PROPOSED"; attempt++) {
        row = await store.open({
          actionKey: `restore:${record.id}:${attempt}`, kind: "RESTORE",
          expected: { source: request.source, restore: batch.map((k) => k.toXdr("base64")) },
        });
      }
      if (row?.state !== "PROPOSED") throw new EstimateUnavailable("RESTORE_NOT_DONE");
      const [account, latest] = await together([server.getAccount(request.source), server.getLatestLedger()]);
      const now = Number(latest.closeTime);
      const maxTime = now + 60;
      const tx = await restoreTransaction(server, {
        source: request.source, sequence: account.sequenceNumber(), passphrase, keys: batch,
        maxFee: request.restoreFeeStroops!, timebounds: { minTime: minTimeOf(row, now), maxTime },
      });
      const fee = BigInt(tx.fee);
      row = await store.transition(row.id, row.version, "VALIDATED");
      row = await store.transition(row.id, row.version, "RESERVED");
      row = await store.transition(row.id, row.version, "SIMULATED", {
        effect: { maxFeeStroops: fee.toString() }, ...(deps.reservation ? { reservation: deps.reservation(fee) } : {}),
      });
      const signature = await deps.envelopeSigner.signEnvelope(tx.toXdr(), passphrase);
      tx.addSignature(deps.envelopeSigner.publicKey, Buffer.from(signature).toString("base64"));
      row = await store.transition(row.id, row.version, "SIGNED_PERSISTED", {
        txHash: Buffer.from(tx.hash()).toString("hex"), signedXdr: tx.toXdr(), validUntil: maxTime,
      });
      const sent = await submit(row);
      if (sent.state !== "CONFIRMED" && sent.state !== "RECONCILED") throw new EstimateUnavailable("RESTORE_NOT_DONE");
    }
  }

  /**
   * The envelope for a simulation, declaring also what a pinned pool writes only once time has moved. A widening the fee
   * ceiling has no room for is left off: it never turns a request that fits into one that is refused.
   */
  async function assemble(server: RpcPort, tx: Transaction, simulation: Simulation, request: ActionRequest): Promise<Transaction> {
    const wider = rpc.assembleTransaction(tx, await widenSimulation(server, simulation)).build();
    return BigInt(wider.fee) <= ceiling(wider, request) ? wider : rpc.assembleTransaction(tx, simulation).build();
  }

  async function simulate(server: RpcPort, tx: Transaction, mode: "record" | "enforce"): Promise<Simulation | null> {
    const result = await server.simulateTransaction(tx, undefined, mode);
    if (rpc.Api.isSimulationError(result)) {
      if (isBudgetRefusal(result.error)) return null;
      throw new Refusal("SIMULATION_FAILED", { error: safeDiagnostic(result.error) });
    }
    const first = await restoreFirst(server, result);
    if (first.length) throw new NeedsRestore(first);
    return result;
  }

  /** Throws unless a local estimate is possible for this contract, within the request's fee ceiling. */
  async function estimatorFor(server: RpcPort, { call: { contract }, maxFeeStroops }: ActionRequest): Promise<LocalEstimate & { wasmHash: string }> {
    const local = deps.localEstimate;
    if (!local) throw new Refusal("ESTIMATOR_UNAVAILABLE", { error: "Error(Budget, ExceededLimit)" });
    // The fee is fixed, so a ceiling below it is known before anyone signs or waits for an estimate.
    const fee = local.resourceFeeStroops + local.inclusionFeeStroops;
    if (fee > maxFeeStroops) throw new Refusal("FEE_CAP_EXCEEDED", { feeStroops: fee.toString() });
    const wasmHash = await local.wasmHashOf(contract);
    if (!wasmHash) throw new Refusal("WASM_HASH_UNKNOWN", { contract });
    await assertDeployedCode(server, contract, wasmHash);
    return { ...local, wasmHash };
  }

  /**
   * A simulation made in the ledger that last wrote one of its entries sees no time pass since that write, and a
   * contract that accrues with time then leaves those writes out of the footprint; the transaction fails on the ledger.
   * Waits for the next ledger and simulates again, a bounded number of times.
   */
  async function afterLastWrite(server: RpcPort, tx: Transaction, mode: "record" | "enforce", first: Simulation): Promise<Simulation | null> {
    let simulation = first;
    for (let i = 0; i < RESIMULATIONS && await writtenIn(server, simulation); i++) {
      const { wait, count } = looks(LEDGER_POLLS, deps.poll?.intervalMs ?? 1000);
      for (let poll = 0; poll < count && (await server.getLatestLedger()).sequence <= simulation.latestLedger; poll++) await pause(wait);
      const next = await simulate(server, tx, mode);
      if (!next) return null;
      simulation = next;
    }
    return simulation;
  }

  async function writtenIn(server: RpcPort, simulation: Simulation): Promise<boolean> {
    const keys = [...simulation.transactionData.getReadOnly(), ...simulation.transactionData.getReadWrite()];
    try {
      for (let i = 0; i < keys.length; i += 200) {
        const { entries } = await server.getLedgerEntries(...keys.slice(i, i + 200));
        if (entries.some((e) => (e.lastModifiedLedgerSeq ?? 0) >= simulation.latestLedger)) return true;
      }
    } catch { /* this only improves the footprint: without the answer the first simulation stands */ }
    return false;
  }

  async function signEntry(entry: xdr.SorobanAuthorizationEntry, source: string, validUntilLedger: number) {
    const credentials = credentialsOf(entry);
    if (!credentials) return entry;
    const before = decodeAuth(entry, source);
    const signer = deps.authSigners?.find((s) => s.address === before.address);
    if (!signer) throw new Refusal("SIGNER_MISSING", { address: before.address });
    const signed = xdr.SorobanAuthorizationEntry.fromXdr(await signer.signAuthEntry(entry.toXdr("base64"), validUntilLedger, passphrase), "base64");
    const after = credentialsOf(signed);
    if (!after || signed.credentials.type !== entry.credentials.type || after.nonce !== credentials.nonce
      || after.signatureExpirationLedger !== validUntilLedger || stableJson(decodeAuth(signed, source)) !== stableJson(before)) {
      throw new Refusal("SIGNER_ALTERED_ENTRY", { address: before.address });
    }
    return signed;
  }

  /** The assembled envelope must carry our call and exactly our authorization entries. */
  function assertEnvelope(tx: Transaction, request: ActionRequest, auth: xdr.SorobanAuthorizationEntry[]) {
    const operation = tx.operations[0];
    if (tx.operations.length !== 1 || tx.source !== request.source || operation?.type !== "invokeHostFunction") throw new Refusal("ENVELOPE_MISMATCH");
    const wanted = new Contract(request.call.contract).call(request.call.fn, ...request.call.args).body;
    if (wanted.type !== "invokeHostFunction" || operation.func.toXdr("base64") !== wanted.invokeHostFunctionOp.hostFunction.toXdr("base64")) {
      throw new Refusal("ENVELOPE_MISMATCH");
    }
    const actual = (operation.auth ?? []).map((a) => a.toXdr("base64"));
    if (stableJson(actual) !== stableJson(auth.map((a) => a.toXdr("base64")))) throw new Refusal("ENVELOPE_MISMATCH");
  }

  /**
   * Reached only from SIGNED_PERSISTED, i.e. the bytes are stored and were never sent. `request` is given when the
   * caller is asking for this very action, which alone may be sent a second time (see {@link again}).
   */
  async function submit(record: ExecutionRecord, request?: ActionRequest): Promise<ExecutionRecord> {
    const { server, tx, marked } = await beforeSend(store, record, async () => {
      const server = await client.rpc();
      const tx = storedTransaction(record);
      const latest = await server.getLatestLedger();
      if (Number(latest.closeTime) > record.validUntil!) {
        return { server, tx, marked: await store.transition(record.id, record.version, "FAILED", { denialCode: "EXPIRED_UNSENT" }) };
      }
      // Marked before sending: after a crash the row says a send may have happened, and is only looked up by hash.
      return { server, tx, marked: await store.transition(record.id, record.version, "SUBMITTED", { attempt: true }) };
    });
    return marked.state === "SUBMITTED" ? send(marked, server, tx, request) : marked;
  }

  /** Sends bytes whose row already says SUBMITTED, and follows them. */
  async function send(marked: ExecutionRecord, server: RpcPort, tx: Transaction, request?: ActionRequest): Promise<ExecutionRecord> {
    const current = marked;
    let status: rpc.Api.SendTransactionStatus;
    try {
      status = (await server.sendTransaction(tx)).status;
    } catch {
      return store.transition(current.id, current.version, "UNKNOWN", { denialCode: "SEND_NO_RESPONSE" });
    }
    hit("after_send");
    if (status === "TRY_AGAIN_LATER") return store.transition(current.id, current.version, "UNKNOWN", { denialCode: "TRY_AGAIN_LATER" });
    if (status === "ERROR") {
      const found = await server.getTransaction(current.txHash!);
      if (found.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
        return store.transition(current.id, current.version, "FAILED", { denialCode: "SUBMIT_REJECTED" });
      }
      return resolve(current);
    }
    const { attempts, intervalMs } = deps.poll ?? { attempts: 30, intervalMs: 1000 };
    const { wait, count } = looks(attempts, intervalMs);
    let failed: rpc.Api.GetFailedTransactionResponse | null = null;
    for (let i = 0; i < count; i++) {
      let unanswered = false;
      try {
        const found = await server.getTransaction(current.txHash!);
        if (found.status === rpc.Api.GetTransactionStatus.SUCCESS) return settle(current, found);
        if (found.status === rpc.Api.GetTransactionStatus.FAILED) {
          failed = found;
          break;
        }
      } catch {
        // A failed lookup says nothing about the transaction.
        unanswered = true;
      }
      // A node that does not answer, or says to slow down, is given the whole interval, out of the same patience.
      if (unanswered && wait > 0) i += Math.ceil(intervalMs / wait) - 1;
      await pause(unanswered ? intervalMs : wait);
    }
    if (!failed) return store.transition(current.id, current.version, "UNKNOWN", { denialCode: "POLL_TIMEOUT" });
    const retry = request && await again(current, request, failed);
    return retry ? send(retry.record, server, retry.tx) : settle(current, failed);
  }

  /**
   * One more send, and only for a transaction the ledger says failed for touching an entry outside its footprint: no
   * contract refused it, and no authorisation nonce was used. It is simulated afresh and carries the same signed
   * entries and time bounds. The row moves to the new bytes in one step, still SUBMITTED, before they are sent, and
   * keeps the failed hash and what it cost. Null, leaving the failure to be recorded as it is, if it was already sent
   * twice, anything has expired, the new simulation declares no write the failed one lacked, or the new transaction cannot be made within the fee ceiling.
   */
  async function again(record: ExecutionRecord, request: ActionRequest, failed: rpc.Api.GetFailedTransactionResponse) {
    if (record.attempts !== 1 || ledgerFailureCode(failed) !== "FOOTPRINT_EXCEEDED") return null;
    try {
      const server = await client.rpc();
      const old = storedTransaction(record);
      const auth = (old.operations[0] as { auth?: xdr.SorobanAuthorizationEntry[] }).auth ?? [];
      const latest = await server.getLatestLedger();
      if (Number(latest.closeTime) > record.validUntil! - SEND_MARGIN) return null;
      // Only a signed entry's nonce guarantees the call happens once, whatever the RPC said about the first send.
      if (!auth.some((entry) => credentialsOf(entry) !== null)) return null;
      if (auth.some((entry) => (credentialsOf(entry)?.signatureExpirationLedger ?? Infinity) <= latest.sequence + 2)) return null;
      const account = await server.getAccount(old.source);
      const built = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: passphrase, timebounds: { ...old.timeBounds! } })
        .addOperation(Operation.invokeContractFunction({ contract: request.call.contract, function: request.call.fn, args: [...request.call.args], auth }))
        .build();
      const mode = auth.length ? "enforce" : "record";
      let simulation = await simulate(server, built, mode);
      if (simulation) simulation = await afterLastWrite(server, built, mode, simulation);
      if (!simulation) return null;
      const tx = await assemble(server, built, simulation, request);
      assertEnvelope(tx, request, auth);
      // With nothing new declared to write it would fail the same way, for another fee.
      const before = new Set(writes(old));
      if (!writes(tx).some((key) => !before.has(key))) return null;
      const fee = BigInt(tx.fee);
      if (fee > ceiling(tx, request)) return null;
      const signature = await deps.envelopeSigner.signEnvelope(tx.toXdr(), passphrase);
      tx.addSignature(deps.envelopeSigner.publicKey, Buffer.from(signature).toString("base64"));
      const spent = receiptEffect(record, failed);
      const next = await store.transition(record.id, record.version, "SUBMITTED", {
        txHash: Buffer.from(tx.hash()).toString("hex"), signedXdr: tx.toXdr(), attempt: true, denialCode: null,
        effect: {
          simulatedLedger: simulation.latestLedger, maxFeeStroops: fee.toString(), feeCharged: spent.feeCharged,
          retried: { txHash: record.txHash, ledger: failed.ledger, feeCharged: spent.feeCharged },
        },
        // The sponsor holds what the failed one cost as well as this one.
        ...(deps.reservation ? { reservation: deps.reservation(BigInt(spent.feeCharged) + fee) } : {}),
      });
      return { record: next, tx };
    } catch {
      return null;
    }
  }

  /** One lookup by hash. It never sends. */
  async function resolve(record: ExecutionRecord): Promise<ExecutionRecord> {
    return (await lookup(record)).record;
  }

  /** `pastBound`: the node that answered has closed a ledger after the envelope's maxTime. */
  async function lookup(record: ExecutionRecord): Promise<{ record: ExecutionRecord; pastBound: boolean }> {
    const server = await client.rpc();
    const tx = storedTransaction(record);
    const found = await server.getTransaction(record.txHash!);
    if (found.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) return { record: await settle(record, found), pastBound: false };
    // Proof of non-inclusion: the time bound has passed, the RPC still holds every ledger since it opened, and the
    // account has not used this sequence number. A used number contradicts the answer, or something else took it.
    const expired = Number(found.latestLedgerCloseTime) > record.validUntil!;
    const covered = Number(found.oldestLedgerCloseTime) <= Number(tx.timeBounds!.minTime);
    let reason = expired ? "RETENTION_GAP" : "NOT_FOUND_YET";
    if (expired && covered) {
      const account = await server.getAccount(tx.source);
      if (BigInt(account.sequenceNumber()) < BigInt(tx.sequence)) {
        return { record: await store.transition(record.id, record.version, "FAILED", { denialCode: "EXPIRED_NOT_INCLUDED" }), pastBound: true };
      }
      reason = "SEQUENCE_CONSUMED";
    }
    const current = record.state === "SUBMITTED" ? await store.transition(record.id, record.version, "UNKNOWN", { denialCode: reason }) : record;
    return { record: current, pastBound: expired };
  }

  /** What the ledger's events say moved. Extra: nothing about them may keep a transaction from being settled. */
  const movesIn = (found: rpc.Api.GetSuccessfulTransactionResponse | rpc.Api.GetFailedTransactionResponse) => {
    try {
      if (found.status !== rpc.Api.GetTransactionStatus.SUCCESS) return {};
      const moves = movesOf(found.events?.contractEventsXdr, client.network.networkId);
      return moves.length ? { moves } : {};
    } catch {
      return {};
    }
  };

  /** `feeCharged` is what the action cost, including a first send that failed. */
  const receiptEffect = (record: ExecutionRecord, found: rpc.Api.GetSuccessfulTransactionResponse | rpc.Api.GetFailedTransactionResponse) => {
    const retried = record.effect?.retried as { feeCharged: string } | undefined;
    return {
      ledger: found.ledger,
      feeCharged: (BigInt(found.resultXdr.feeCharged.toString()) + BigInt(retried?.feeCharged ?? 0)).toString(),
      ...(retried ? { retried } : {}),
      ...(found.status === rpc.Api.GetTransactionStatus.SUCCESS && found.returnValue ? { returnValue: found.returnValue.toXdr("base64") } : {}),
      ...movesIn(found),
    };
  };

  async function settle(record: ExecutionRecord, found: rpc.Api.GetSuccessfulTransactionResponse | rpc.Api.GetFailedTransactionResponse) {
    // Only an explicit SUCCESS or FAILED settles. Any other answer proves nothing.
    if (found.status !== rpc.Api.GetTransactionStatus.SUCCESS && found.status !== rpc.Api.GetTransactionStatus.FAILED) {
      return record.state === "SUBMITTED" ? store.transition(record.id, record.version, "UNKNOWN", { denialCode: "UNREADABLE_ANSWER" }) : record;
    }
    const effect = receiptEffect(record, found);
    if (found.status === rpc.Api.GetTransactionStatus.FAILED) {
      // Final. Apart from the one second send in `again`, a new attempt is a new request, simulated and signed afresh.
      return store.transition(record.id, record.version, "FAILED", { denialCode: ledgerFailureCode(found), effect });
    }
    const confirmed = await store.transition(record.id, record.version, "CONFIRMED", { effect, denialCode: null });
    hit("after_confirm");
    return reconcile(confirmed, found);
  }

  /** A row without its receipt (confirmed by its nonce) has no effect to judge yet: the receipt is read first. */
  function confirmed(record: ExecutionRecord): Promise<ExecutionRecord> {
    return record.effect?.ledger === undefined ? completeConfirmed(record) : reconcile(record);
  }

  /** `receipt` is the successful answer just received for this record's hash, which spares asking for it again. */
  async function reconcile(record: ExecutionRecord, receipt?: rpc.Api.GetSuccessfulTransactionResponse): Promise<ExecutionRecord> {
    // A restore has no effect of its own to judge: the action it was made for simulates again.
    if (!deps.verifyEffect || record.kind === "RESTORE") return record;
    const verdict = await deps.verifyEffect(record, receipt);
    // Not this pipeline's to judge: it stays confirmed until the one whose action it is reads its effects.
    if (!verdict) return record;
    const effect = { ...record.effect, observed: verdict.effect };
    return verdict.ok
      ? store.transition(record.id, record.version, "RECONCILED", { effect, denialCode: null })
      : store.transition(record.id, record.version, "CONFIRMED", { effect, denialCode: "POSTCONDITION_MISMATCH" });
  }

  /**
   * Confirmed by other means than its own receipt, so no effect is known. Checks it once the receipt can be read; until
   * then nothing changes. A receipt that says FAILED contradicts the confirmation and is kept as a mismatch.
   */
  async function completeConfirmed(record: ExecutionRecord): Promise<ExecutionRecord> {
    storedTransaction(record);
    const found = await (await client.rpc()).getTransaction(record.txHash!);
    const succeeded = found.status === rpc.Api.GetTransactionStatus.SUCCESS;
    if (!succeeded && found.status !== rpc.Api.GetTransactionStatus.FAILED) return record;
    const effect = { ...record.effect, ...receiptEffect(record, found) };
    if (!succeeded) return store.transition(record.id, record.version, "CONFIRMED", { effect, denialCode: "POSTCONDITION_MISMATCH" });
    return reconcile(await store.transition(record.id, record.version, "CONFIRMED", { effect, denialCode: null }), found);
  }

  /** The keys a transaction declares it may write. */
  const writes = (tx: Transaction): string[] =>
    (tx.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData?: xdr.SorobanTransactionData } } } })
      .v1.tx.ext.sorobanData?.resources.footprint.readWrite.map((key) => key.toXdr("base64")) ?? [];

  function storedTransaction(record: ExecutionRecord): Transaction {
    const tx = TransactionBuilder.fromXdr(record.signedXdr!, passphrase) as Transaction;
    if (Buffer.from(tx.hash()).toString("hex") !== record.txHash) throw new Refusal("STORED_TRANSACTION_CORRUPT", { executionId: record.id });
    return tx;
  }

  return {
    run,
    /** Looks an in-flight execution up by hash (recovery workers). Never submits. */
    async reconcileById(id: string): Promise<ExecutionRecord> {
      const record = await store.get(id);
      if (record.state === "SUBMITTED" || record.state === "UNKNOWN") {
        return store.withLane(record.expected.source as string, async () => {
          const current = await store.get(id);
          return current.state === "SUBMITTED" || current.state === "UNKNOWN" ? resolve(current) : current;
        });
      }
      if (record.state === "SIGNED_PERSISTED") {
        return store.withLane(record.expected.source as string, async () => {
          const current = await store.get(id);
          if (current.state !== "SIGNED_PERSISTED") return current;
          const server = await client.rpc();
          const expired = Number((await server.getLatestLedger()).closeTime) > current.validUntil!;
          return expired ? store.transition(current.id, current.version, "FAILED", { denialCode: "EXPIRED_UNSENT" }) : current;
        });
      }
      if (record.state !== "CONFIRMED") return record;
      return confirmed(record);
    },
  };
}
