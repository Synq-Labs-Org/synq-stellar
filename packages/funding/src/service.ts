/**
 * Idempotent funding activities. Each reads the durable row, does at most one outside effect and records what it
 * proved, so a workflow (or a restart) can call any of them again in any order.
 */
import { createHash } from "node:crypto";
import type { ChainEvent } from "@sync-stellar/chain-stellar";
import { cctpToStellar, Refusal, stellarToCctp } from "@sync-stellar/domain";
import {
  ARC, buildApproveCall, buildBurnCall, decodeForwarderHook, decodeMessage, messageHash, messageMismatches, mintAndForwardCall,
  preflightApprove, preflightBurn, preflightSignedBurn, sentMessages, STELLAR, verifyAttested, type BurnExpectation, type EvmCall, type Hex,
} from "@sync-stellar/plugin-cctp";
import type { Pool } from "@sync-stellar/ledger";
import { keccak256 } from "viem";
import { creditFromEvents, receiverRecovered, sacTransfer } from "./events.ts";
import { createIntent, type DepositIntent, type IntentFields } from "./intent.ts";
import { advance, applyCredit, patch, rank, withFlag, withoutFlag, type Deposit, type Flag, type Progress, type State } from "./machine.ts";
import type { Action, FundingPorts } from "./ports.ts";
import { createFundingStore } from "./store.ts";

export interface FundingOptions {
  /** A burn is not offered when the intent expires sooner than this. */
  readonly minSecondsBeforeBurn?: number;
  /** The token CCTP mints. Only a local host, which cannot reuse the testnet address, overrides it. */
  readonly cctpAsset?: string;
  readonly recoveries?: number;
  readonly refusedRecoveries?: number;
  /** A pass over many deposits starts no further send once its sends have taken this long. */
  readonly recoveryPassMs?: number;
  readonly attestationRefetches?: number;
  /** Takes the line saying a deposit's recovery needs attention. It names no person, deposit or address. */
  readonly log?: (line: string) => void;
  /** Fault injection: a throw here behaves like the process dying at that point. */
  readonly checkpoint?: (point: Checkpoint) => void;
}
export type Checkpoint = "after_burn_persisted" | "after_broadcast" | "after_attestation_claimed" | "after_mint_sent" | "after_finalize_sent";

/**
 * `recoveries`: sends of `recover` per deposit that reach a ledger, or may have. `refusedRecoveries`: tries in a row
 * that did not, each of which leaves an execution row; after that many, one a day. `attestationRefetches`: stored attestations a refused mint may discard.
 */
export const DEFAULT_FUNDING_LIMITS = { recoveries: 8, refusedRecoveries: 48, attestationRefetches: 5 };
/** Tries in a row that returned nothing before the member is told. */
const REFUSALS_BEFORE_ATTENTION = 5;
/** How often a receiver that is no longer sent for is looked at again, to see whether someone else emptied it. */
const RECHECK_SECONDS = 3600;
/** Deposits one batch of transfers may look into; the rest are picked up by their next transfer. */
const MAX_PER_BATCH = 20;
const DONE = ["CONFIRMED", "RECONCILED"];
/** Sends run one at a time beside dispatch and reconciliation, and one that gets no answer takes about half a minute. */
const RECOVERY_PASS_MS = 10_000;
/** The wait between tries once `refusedRecoveries` in a row have returned nothing. */
const DAILY_SECONDS = 86_400;
/** A failed execution with one of these was proven never to be in a ledger, so it cost the relayer nothing. */
const NEVER_INCLUDED = ["NEVER_SENT", "EXPIRED_UNSENT", "EXPIRED_NOT_INCLUDED", "SUBMIT_REJECTED"];
/** After a try that returned nothing: a minute, doubling for each one in a row, up to an hour. */
const retryWait = (failures: number) => Math.min(60 * 2 ** (failures - 1), 3600);
const recoveriesUsed = (p: Progress) => p.recoverSpent ?? p.recoverAttempt ?? 0;
const IN_FLIGHT = ["SIGNED_PERSISTED", "SUBMITTED", "UNKNOWN", "PROPOSED", "VALIDATED", "RESERVED", "SIMULATED"];

export function createFunding(pool: Pool, ports: FundingPorts, options: FundingOptions = {}) {
  const store = createFundingStore(pool);
  const margin = options.minSecondsBeforeBurn ?? 1800;
  const maxRecoveries = options.recoveries ?? DEFAULT_FUNDING_LIMITS.recoveries;
  const maxRefused = options.refusedRecoveries ?? DEFAULT_FUNDING_LIMITS.refusedRecoveries;
  const passMs = options.recoveryPassMs ?? RECOVERY_PASS_MS;
  const hit = (p: Checkpoint) => options.checkpoint?.(p);
  const log = options.log ?? ((line: string) => console.log(line));

  const change = async (id: string, fn: (d: Deposit) => Deposit) => (await store.update(id, (d) => ({ deposit: fn(d), result: null }))).deposit;
  const to = (id: string, state: State, progress: Progress = {}, clear: Flag[] = []) =>
    change(id, (d) => clear.reduce(withoutFlag, advance(patch(d, progress), state)));
  const flag = (id: string, f: Flag) => change(id, (d) => withFlag(d, f));

  async function cctp(id: string): Promise<Deposit> {
    const d = await store.get(id);
    if (d.intent.route !== "CCTP") throw new Refusal("NOT_A_CCTP_INTENT", { id });
    return d;
  }

  async function requireRoute(): Promise<void> {
    const status = await ports.route();
    if (!status.enabled) throw new Refusal("CCTP_ROUTE_DISABLED", { failures: status.failures.join(",") });
  }

  function expectation(i: DepositIntent): BurnExpectation {
    const fee = stellarToCctp(i.maxFee);
    return { amount: stellarToCctp(i.amount), receiver: i.receiver!, intentId: i.id, maxFee: fee, feeCap: fee };
  }

  /** Burn preconditions: route pinned, intent far from expiry, receiver deployed and registered exactly as intended. */
  async function requireBurnable(d: Deposit): Promise<void> {
    if (d.state === "CREATED") throw new Refusal("INTENT_NOT_READY", { id: d.intent.id });
    if (d.flags.includes("QUARANTINED")) throw new Refusal("INTENT_QUARANTINED", { id: d.intent.id });
    if (ports.now() + margin >= d.intent.expiresAt) throw new Refusal("INTENT_EXPIRING", { id: d.intent.id });
    await requireRoute();
    await verifyOnChain(d.intent);
  }

  const refuse = (field: string) => new Refusal("RECEIVER_NOT_READY", { field });

  /** The deployed receiver's constructor values. The signed intent does not carry the recovery address, so check first. */
  async function verifyReceiver(i: DepositIntent): Promise<void> {
    if (i.receiver !== null) {
      const c = await ports.stellar.receiverConfig(i.receiver);
      if (!c) throw refuse("deployed");
      const wrong = Object.entries({
        wasmHash: c.wasmHash === ports.receiverWasmHash, vault: c.vault === i.vault, asset: c.asset === i.asset,
        intentId: c.intentId === i.id, member: c.member === i.member, recovery: c.recovery === i.recovery,
      }).find(([, ok]) => !ok);
      if (wrong) throw refuse(wrong[0]);
    }
  }

  async function verifyOnChain(i: DepositIntent): Promise<void> {
    await verifyReceiver(i);
    if (i.receiver !== null) {
      const v = await ports.stellar.vaultIntent(i.vault, i.id);
      if (!v) throw refuse("registered");
      if (v.id !== i.id || v.member !== i.member || v.receiver !== i.receiver || v.maxAmount !== i.amount || v.minShares !== i.minShares
        || v.mandateHash !== i.mandateHash || v.expiresAt !== BigInt(i.expiresAt)) throw refuse("registration");
      if (!(await ports.stellar.intentLive(i.vault, i.id))) throw refuse("live");
    }
  }

  async function createDeposit(fields: IntentFields): Promise<Deposit> {
    if (fields.route === "CCTP" && fields.asset !== (options.cctpAsset ?? STELLAR.usdc)) throw new Refusal("INTENT_INVALID", { field: "asset" });
    return store.create(createIntent(fields));
  }

  async function markReady(id: string): Promise<Deposit> {
    const d = await store.get(id);
    if (d.state !== "CREATED") return d;
    if (ports.now() >= d.intent.expiresAt) throw new Refusal("INTENT_EXPIRING", { id });
    if (d.intent.route === "CCTP") await requireRoute();
    await verifyOnChain(d.intent);
    return to(id, "READY");
  }

  /** The exact approval for the wallet. It is checked again like the burn. */
  async function approveCall(id: string): Promise<EvmCall> {
    const d = await cctp(id);
    await requireBurnable(d);
    const e = expectation(d.intent);
    const call = buildApproveCall(e);
    preflightApprove(call, e);
    return call;
  }

  /** Wallet flow: hands out the burn call once. A second request is refused, because the first may have been sent. */
  async function issueBurn(id: string): Promise<EvmCall> {
    const d = await cctp(id);
    await requireBurnable(d);
    const e = expectation(d.intent);
    const call = buildBurnCall(e);
    preflightBurn(call, e);
    await change(id, (current) => {
      const p = current.progress;
      if (p.burnIssuedAt !== undefined || p.signedBurn || p.sourceTx) throw new Refusal("BURN_ALREADY_ISSUED", { id });
      return patch(current, { burnIssuedAt: ports.now() });
    });
    return call;
  }

  /**
   * Server-signed flow (testnet operator key). The signed bytes and their hash are stored before the first broadcast,
   * so a restart re-sends those bytes and can never create a second burn.
   */
  async function submitBurn(id: string, sign: (call: EvmCall) => Promise<Hex>): Promise<Deposit> {
    let d = await cctp(id);
    if (!d.progress.signedBurn) {
      if (d.progress.sourceTx || d.progress.burnIssuedAt !== undefined) throw new Refusal("BURN_ALREADY_ISSUED", { id });
      await requireBurnable(d);
      const e = expectation(d.intent);
      const call = buildBurnCall(e);
      preflightBurn(call, e);
      const raw = await sign(call);
      await preflightSignedBurn(raw, e);
      // Only the first signed transaction is kept; a concurrent loser is discarded unsent.
      d = await change(id, (current) => current.progress.signedBurn || current.progress.sourceTx || current.progress.burnIssuedAt !== undefined
        ? current : advance(patch(current, { signedBurn: raw, sourceTx: keccak256(raw) }), "SOURCE_SUBMITTED"));
      if (!d.progress.signedBurn) throw new Refusal("BURN_ALREADY_ISSUED", { id });
      hit("after_burn_persisted");
    }
    if (rank(d.state) > rank("SOURCE_SUBMITTED") || (await ports.source.receipt(d.progress.sourceTx!))) return d;
    try {
      await ports.source.broadcast(d.progress.signedBurn as Hex);
    } catch {
      return flag(id, "UNKNOWN"); // resolved by hash in confirmSource
    }
    hit("after_broadcast");
    return change(id, (current) => withoutFlag(current, "UNKNOWN"));
  }

  /** Wallet flow: the client reports the hash. It is replaced only while the old one has no receipt or was refused. */
  async function recordSourceTx(id: string, txHash: string): Promise<Deposit> {
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw new Refusal("CCTP_BAD_TX_HASH");
    const hash = txHash.toLowerCase();
    const d = await cctp(id);
    if (d.progress.sourceTx === hash) return d;
    if (d.state === "CREATED") throw new Refusal("INTENT_NOT_READY", { id });
    const previous = d.progress.sourceTx;
    // A hash that was refused or reverted is not this intent's burn, so it may be corrected.
    const refused = d.flags.includes("QUARANTINED") || d.flags.includes("FAILED_PRE_BURN");
    if (previous && (rank(d.state) >= rank("SOURCE_CONFIRMED") || d.progress.signedBurn || (!refused && (await ports.source.receipt(previous))))) {
      throw new Refusal("SOURCE_TX_CONFLICT", { id });
    }
    return change(id, (current) => current.progress.sourceTx === previous && rank(current.state) < rank("SOURCE_CONFIRMED")
      ? advance(patch(current, { sourceTx: hash }), "SOURCE_SUBMITTED") : current);
  }

  async function confirmSource(id: string): Promise<Deposit> {
    const d = await cctp(id);
    // Not gated on state: the bridge proof is still recorded when a third party delivered and credit came first.
    if (d.progress.sourceMessage || !d.progress.sourceTx) return d;
    const receipt = await ports.source.receipt(d.progress.sourceTx);
    if (!receipt) return d;
    if (receipt.status !== "success") return flag(id, "FAILED_PRE_BURN");
    const e = expectation(d.intent);
    const messages = sentMessages(receipt);
    const match = messages.find((m) => messageMismatches(decodeMessage(m), e).length === 0);
    if (!match) {
      await store.quarantine(`arc:${d.progress.sourceTx}`, "SOURCE_TX_DOES_NOT_MATCH_INTENT", {
        claimedIntent: id, sourceTx: d.progress.sourceTx, messages, mismatches: messages.map((m) => messageMismatches(decodeMessage(m), e)),
      });
      return flag(id, "QUARANTINED");
    }
    // One transaction can carry several burns. Any other one bound for Stellar is matched to its intent or traced.
    for (const other of messages) {
      if (other === match) continue;
      try {
        if (decodeMessage(other).destinationDomain === STELLAR.domain) await observeMessage(other);
      } catch (error) {
        // Unreadable: it names nobody, and must not hold back this deposit.
        if (!(error instanceof Refusal)) throw error;
      }
    }
    return to(id, "SOURCE_CONFIRMED", { sourceMessage: match }, ["UNKNOWN", "FAILED_PRE_BURN", "QUARANTINED"]);
  }

  async function pollAttestation(id: string): Promise<{ deposit: Deposit; retryAfterSeconds?: number }> {
    let d = await cctp(id);
    if (d.progress.attestation || !d.progress.sourceMessage) return { deposit: d };
    d = await to(id, "ATTESTING");
    // The burn happened, so delivery continues even when the intent has expired.
    if (!d.credit && ports.now() >= d.intent.expiresAt) d = await flag(id, "EXPIRED_POST_BURN");
    const answer = await ports.attestations.poll(ARC.domain, d.progress.sourceTx!);
    if (answer.status === "rate_limited") return { deposit: d, retryAfterSeconds: answer.retryAfterSeconds };
    if (answer.status !== "complete") return { deposit: d };
    for (const m of answer.messages) {
      let verified;
      try {
        verified = verifyAttested(m.message, d.progress.sourceMessage!, expectation(d.intent));
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        continue;
      }
      const hash = messageHash(m.message);
      const owner = await store.claimMessage({
        sourceDomain: ARC.domain, nonce: verified.nonce, intentId: id, sourceTx: d.progress.sourceTx!, messageHash: hash,
        amountAtoms: cctpToStellar(verified.body.amount), feeAtoms: cctpToStellar(verified.body.feeExecuted),
      });
      if (owner !== id) {
        await store.quarantine(`cctp:${ARC.domain}:${verified.nonce}:conflict`, "NONCE_CLAIMED_ELSEWHERE", { claimedIntent: id, sourceTx: d.progress.sourceTx, messageHash: hash });
        return { deposit: await flag(id, "QUARANTINED") };
      }
      hit("after_attestation_claimed");
      return { deposit: await to(id, "ATTESTED", { nonce: verified.nonce, messageHash: hash, message: m.message, attestation: m.attestation }, ["UNKNOWN"]) };
    }
    return { deposit: await flag(id, "UNKNOWN") };
  }

  /** Runs one pipeline action; a new attempt number is used only after the previous one ended with no effect. */
  async function act(d: Deposit, kind: Action["kind"], key: string, attemptField: "mintAttempt" | "finalizeAttempt", call: Pick<Action, "contract" | "fn" | "args">) {
    const attempt = d.progress[attemptField] ?? 0;
    const result = await ports.stellar.execute({ ...call, kind, groupId: d.intent.groupId, actionKey: `${key}:${attempt}` });
    if (!DONE.includes(result.state) && !IN_FLIGHT.includes(result.state)) {
      await change(d.intent.id, (c) => (c.progress[attemptField] ?? 0) === attempt ? patch(c, { [attemptField]: attempt + 1 }) : c);
    }
    return result;
  }

  async function relayMint(id: string): Promise<Deposit> {
    const d = await cctp(id);
    const { nonce, message, attestation } = d.progress;
    if (rank(d.state) >= rank("DEST_CONFIRMED") || !nonce || !message || !attestation) return d;
    // Anyone holding the public message can relay it first; the chain's nonce is the answer either way.
    const key = `cctp-mint:${ARC.domain}:${nonce}`;
    if (await ports.stellar.isNonceUsed(nonce)) {
      // After a crash that followed our own send, only the execution record still has its hash.
      const ours = await ports.stellar.confirmedTx?.(`${key}:${d.progress.mintAttempt ?? 0}`);
      if (!ours) return to(id, "DEST_CONFIRMED", {}, ["UNKNOWN"]);
      await store.recordDestination(ARC.domain, nonce, ours);
      return to(id, "DEST_CONFIRMED", { destinationTx: ours }, ["UNKNOWN"]);
    }
    await requireRoute();
    const result = await act(d, "CCTP_MINT", key, "mintAttempt", mintAndForwardCall(message, attestation));
    hit("after_mint_sent");
    if (DONE.includes(result.state)) {
      await store.recordDestination(ARC.domain, nonce, result.txHash!);
      return to(id, "DEST_CONFIRMED", { destinationTx: result.txHash! }, ["UNKNOWN"]);
    }
    if (await ports.stellar.isNonceUsed(nonce)) return to(id, "DEST_CONFIRMED", {}, ["UNKNOWN"]);
    if (IN_FLIGHT.includes(result.state)) return change(id, (c) => withFlag(advance(c, "DEST_SUBMITTED"), "UNKNOWN"));
    // The mint had no effect. Only the chain can judge the signatures, so what was stored may be damaged: fetch it again.
    return change(id, (c) => {
      const used = c.progress.attestationRefetches ?? 0;
      if (used >= (options.attestationRefetches ?? DEFAULT_FUNDING_LIMITS.attestationRefetches) || c.progress.attestation !== attestation) return c;
      const progress = { ...c.progress };
      delete progress.attestation;
      delete progress.message;
      return { ...c, progress: { ...progress, attestationRefetches: used + 1 } };
    });
  }

  /** Records credit from the vault's confirmed event, if there is one. The only path to CREDITED. */
  async function confirmCredit(id: string, observed?: readonly ChainEvent[]): Promise<Deposit> {
    const d = await store.get(id);
    const i = d.intent;
    const events = observed ?? (await ports.stellar.events(i.receiver ? [i.vault, i.receiver] : [i.vault]));
    const credit = creditFromEvents(i, events, d.progress.depositTx);
    if (!credit) return d;
    const { deposit, result } = await store.update(id, (current) => {
      const { deposit: next, outcome } = applyCredit(current, credit);
      return { deposit: next, result: outcome };
    });
    if (result === "CONFLICT") await store.quarantine(`stellar:${credit.txHash}:credit`, "SECOND_CREDIT_FOR_INTENT", { intent: id, credit });
    return deposit;
  }

  /**
   * For an intent about to be closed as never credited: asks contract state, in case the events that would prove a
   * credit are gone. True leaves it open and marked UNKNOWN.
   */
  async function depositedOnChain(id: string): Promise<boolean> {
    const d = await confirmCredit(id);
    if (d.credit) return true;
    // A recovery the chain reported is its own proof. Without one, only a node past the expiry can say nothing came in.
    if (!(await ports.stellar.deposited(d.intent, d.progress.recoveredTx ? undefined : d.intent.expiresAt))) return false;
    await flag(id, "UNKNOWN");
    return true;
  }

  /** NATIVE: the member signed and sent `vault.deposit`; keep its hash so its event can be matched. */
  async function recordDepositTx(id: string, txHash: string): Promise<Deposit> {
    if (!/^[0-9a-f]{64}$/.test(txHash)) throw new Refusal("BAD_TX_HASH");
    return change(id, (d) => {
      if (d.intent.route !== "NATIVE") throw new Refusal("NOT_A_NATIVE_INTENT", { id });
      if (d.state === "CREATED") throw new Refusal("INTENT_NOT_READY", { id });
      if (d.credit || d.progress.depositTx === txHash) return d;
      // A hash that did not credit may be replaced (the earlier transaction failed or expired).
      return advance(patch(d, { depositTx: txHash }), "DEST_SUBMITTED");
    });
  }

  async function finalize(id: string): Promise<Deposit> {
    let d = await store.get(id);
    if (!d.credit) d = await confirmCredit(id);
    const i = d.intent;
    if (d.credit || i.receiver === null || d.progress.recoveredTx) return d;
    // Delivery first: CCTP needs its mint, a reference route its observed transfer.
    if (rank(d.state) < rank("DEST_CONFIRMED")) return d;
    if ((await ports.stellar.balance(i.asset, i.receiver)) <= 0n) return d;
    if (!(await ports.stellar.intentLive(i.vault, i.id))) {
      // Dead before expiry (cancelled, or its mandate closed): it never comes back, so the money goes home now.
      return ports.now() >= i.expiresAt ? flag(id, "EXPIRED_POST_BURN") : recover(id);
    }
    const result = await act(d, "RECEIVER_FINALIZE", `receiver-finalize:${i.id}`, "finalizeAttempt", { contract: i.receiver, fn: "finalize", args: [] });
    hit("after_finalize_sent");
    d = await confirmCredit(id);
    if (!d.credit && IN_FLIGHT.includes(result.state)) return flag(id, "UNKNOWN");
    return d;
  }

  /** Says so, once, when money is left at a receiver that will not be sent for again; takes it back when that changes. */
  async function markStuck(d: Deposit, recoverable: boolean): Promise<Deposit> {
    const { id, asset, receiver, route } = d.intent;
    const used = recoveriesUsed(d.progress);
    const stuck = recoverable && used >= maxRecoveries && (await ports.stellar.balance(asset, receiver!)) > 0n;
    if (stuck === (d.progress.recoveryStuckAt !== undefined)) return d;
    let marked = false;
    const next = await change(id, (c) => {
      marked = stuck && c.progress.recoveryStuckAt === undefined;
      if (marked) return patch(c, { recoveryStuckAt: ports.now() });
      if (stuck || c.progress.recoveryStuckAt === undefined) return c;
      const progress = { ...c.progress };
      delete progress.recoveryStuckAt;
      return { ...c, progress };
    });
    if (marked) log(`funding-recovery attention=send-limit route=${route} sends=${used}`);
    return next;
  }

  const outOfSends = (p: Progress) => recoveriesUsed(p) >= maxRecoveries;
  const spent = (p: Progress) => outOfSends(p) || (p.recoverFailures ?? 0) >= maxRefused;

  /** Records whether money is still to be returned, so that a later pass, in any process, finds this deposit again. */
  async function schedule(d: Deposit, left: boolean): Promise<Deposit> {
    const due = !left ? undefined
      : spent(d.progress) ? ports.now() + RECHECK_SECONDS : Math.max(d.progress.recoverNotBefore ?? 0, ports.now() + 60);
    if (due === d.progress.recoverDueAt && (left || !d.progress.recoverFailures)) return d;
    return change(d.intent.id, (c) => {
      const progress: Progress = { ...c.progress, ...(due === undefined ? {} : { recoverDueAt: due }) };
      if (due === undefined) {
        delete progress.recoverDueAt;
        delete progress.recoverFailures;
        delete progress.recoverNotBefore;
      }
      return { ...c, progress };
    });
  }

  /** Whether the member is to be told: recovery has given up for now, and the money is still there. */
  async function needsAttention(d: Deposit): Promise<boolean> {
    const { recoveryStuckAt, recoverFailures = 0 } = d.progress;
    const { asset, receiver } = d.intent;
    if (receiver === null || (recoveryStuckAt === undefined && recoverFailures < REFUSALS_BEFORE_ATTENTION)) return false;
    // Anyone may call `recover`; a receiver they emptied needs nobody. A read that fails leaves what is recorded.
    return ports.stellar.balance(asset, receiver).then((atoms) => atoms > 0n, () => true);
  }

  /** Looks again at every receiver whose wait has passed. One that fails is put off, so it cannot hold back the rest. */
  async function retryRecoveries(): Promise<void> {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM deposit_intents WHERE (body->'progress'->>'recoverDueAt')::bigint <= $1
        ORDER BY (body->'progress'->>'recoverDueAt')::bigint LIMIT $2`, [ports.now(), MAX_PER_BATCH]);
    const started = Date.now();
    for (const { id } of rows) {
      // The rest stay due, oldest first, for the next pass.
      if (Date.now() - started >= passMs) break;
      try {
        await recover(id);
      } catch (error) {
        await change(id, (c) => patch(c, { recoverDueAt: ports.now() + 60 }));
        log(`funding-recovery not-retried ${error instanceof Refusal ? error.code : "PROVIDER_ERROR"}`);
      }
    }
  }

  /** Returns funds that can no longer be credited to the intent's fixed recovery address. */
  async function recover(id: string): Promise<Deposit> {
    let d = await confirmCredit(id);
    const i = d.intent;
    if (i.receiver === null) return d;
    const balance = await ports.stellar.balance(i.asset, i.receiver);
    // Before finalize the contract refuses while the intent is live; after it, any excess is returnable.
    // Money can arrive again, so this repeats; each send that reaches a ledger costs the relayer, so dust cannot make it
    // go on for ever.
    const recoverable = balance > 0n && (d.credit !== null || !(await ports.stellar.intentLive(i.vault, i.id)));
    if (recoverable && !outOfSends(d.progress) && ports.now() >= (d.progress.recoverNotBefore ?? 0)) {
      const attempt = d.progress.recoverAttempt ?? 0;
      // Recorded before the send: a process that dies during it leaves the deposit to be found again.
      d = await change(id, (c) => patch(c, { recoverDueAt: ports.now() + 60 }));
      const result = await ports.stellar.execute({ contract: i.receiver, fn: "recover", args: [], kind: "RECEIVER_RECOVER", groupId: i.groupId, actionKey: `receiver-recover:${i.id}:${attempt}` });
      // One still in flight is asked about again under the same key, and counted when it has an outcome.
      if (!IN_FLIGHT.includes(result.state)) {
        const returned = DONE.includes(result.state);
        const sent = returned || (result.state === "FAILED" && !NEVER_INCLUDED.includes(result.denialCode ?? ""));
        // A closed key returns its old record for ever: the next transfer, or try, needs the next key.
        let refusedNow = 0;
        d = await change(id, (c) => {
          if ((c.progress.recoverAttempt ?? 0) !== attempt) return c;
          const failures = returned ? 0 : (c.progress.recoverFailures ?? 0) + 1;
          refusedNow = failures;
          return patch(c, {
            recoverAttempt: attempt + 1, recoverSpent: recoveriesUsed(c.progress) + (sent ? 1 : 0),
            recoverFailures: failures, recoverNotBefore: returned ? 0 : ports.now() + (failures >= maxRefused ? DAILY_SECONDS : retryWait(failures)),
          });
        });
        if (refusedNow === REFUSALS_BEFORE_ATTENTION) log(`funding-recovery attention=refused route=${i.route} tries=${refusedNow}`);
      }
    }
    d = await markStuck(d, recoverable);
    d = await schedule(d, recoverable && (await ports.stellar.balance(i.asset, i.receiver)) > 0n);
    for (const e of await ports.stellar.events([i.receiver])) {
      const r = receiverRecovered(e, i.receiver);
      if (r && r.intentId === i.id) d = await change(id, (c) => patch(c, { recoveredTx: e.txHash, recoveredAtoms: r.amount.toString() }));
    }
    return d;
  }

  /**
   * Looks at confirmed asset transfers into receivers and vaults. A muxed id names an intent only when it arrives at
   * that intent's own receiver; everything else is quarantined with its trace and no member.
   */
  async function observeTransfers(asset: string, events: readonly ChainEvent[]): Promise<void> {
    // Anyone can send dust, so what one batch may cost in reads is fixed.
    const recovering = new Set<string>();
    let sendingMs = 0;
    const vaultEvents = new Map<string, Promise<readonly ChainEvent[] | null>>();
    /** The vault's events in that ledger; null when they cannot be read within the bound. */
    const beside = (vault: string, ledger: number) => {
      const key = `${vault}:${ledger}`;
      let found = vaultEvents.get(key);
      if (!found) {
        if (vaultEvents.size >= MAX_PER_BATCH) return Promise.resolve(null);
        found = ports.stellar.events([vault], ledger).catch((error: unknown) => {
          if (!(error instanceof Refusal)) throw error;
          return null;
        });
        vaultEvents.set(key, found);
      }
      return found;
    };
    for (const e of events) {
      const t = sacTransfer(e, asset);
      if (!t) continue;
      const orphan = (reason: string) => store.quarantine(`stellar:${e.eventId}`, reason, {
        asset, from: t.from, to: t.to, amount: t.amount, muxId: t.muxId, txHash: e.txHash, ledger: e.ledger, eventId: e.eventId,
      });
      let d = await store.byReceiver(t.to);
      // A transfer can arrive before anything has marked the intent ready; the chain still has to show it is.
      if (d && d.state === "CREATED" && d.intent.asset === asset) {
        try {
          d = await markReady(d.intent.id);
        } catch (error) {
          if (!(error instanceof Refusal)) throw error;
        }
      }
      if (!d) {
        // Money sent straight to a vault mints nothing. Deposits and pool withdrawals emit a vault event beside it.
        if (await store.hasVault(t.to)) {
          const found = await beside(t.to, e.ledger);
          if (!found) await orphan("UNVERIFIED_VAULT_TRANSFER");
          else if (!found.some((o) => o.txHash === e.txHash)) await orphan("UNSOLICITED_VAULT_TRANSFER");
        } else if (t.muxId !== null) await orphan("UNKNOWN_DESTINATION_WITH_REFERENCE");
        continue;
      }
      if (d.intent.asset !== asset) continue;
      // The deposit's workflow has ended by now, so this is the only thing that would return later money.
      const due = d.credit || d.progress.recoveredTx || ports.now() >= d.intent.expiresAt;
      if (due && (recoveriesUsed(d.progress) < maxRecoveries || d.progress.recoveryStuckAt === undefined) && !recovering.has(d.intent.id) && recovering.size < MAX_PER_BATCH) {
        recovering.add(d.intent.id);
        // Out of time for this batch: it is left due, and `retryRecoveries` takes it up.
        if (sendingMs >= passMs) d = await change(d.intent.id, (c) => patch(c, { recoverDueAt: ports.now() }));
        else {
          const started = Date.now();
          try {
            d = await recover(d.intent.id);
          } catch (error) {
            if (!(error instanceof Refusal)) throw error;
          }
          sendingMs += Date.now() - started;
        }
      }
      if (d.intent.route === "CCTP") {
        if (t.from !== STELLAR.forwarder) await orphan("UNBOUND_TRANSFER_TO_CCTP_RECEIVER");
      } else if (t.muxId !== d.intent.muxId) {
        await orphan(t.muxId === null ? "MISSING_REFERENCE" : "WRONG_REFERENCE");
      } else if (d.state === "CREATED") {
        await orphan("TRANSFER_BEFORE_INTENT_READY");
      } else {
        // The first matching transfer wins; the row lock decides, and any later one is traced.
        const after = await change(d.intent.id, (c) => c.progress.referenceTx ? c : advance(patch(c, { referenceTx: e.txHash }), "DEST_CONFIRMED"));
        if (after.progress.referenceTx !== e.txHash) await orphan("SECOND_TRANSFER_FOR_REFERENCE");
      }
    }
  }

  /** A bridge message nobody claimed (found by an indexer or relayer). It is traced, never assigned. */
  async function observeMessage(message: string): Promise<"MATCHED" | "QUARANTINED"> {
    const m = decodeMessage(message);
    let reason = "UNKNOWN_INTENT";
    let trailer: string | undefined, recipient: string | undefined;
    try {
      ({ trailer, recipient } = decodeForwarderHook(m.body.hookData));
      if (/^[0-9a-f]{64}$/.test(trailer)) {
        const d = await store.get(trailer);
        const wrong = d.intent.route === "CCTP" ? messageMismatches(m, expectation(d.intent)) : ["route"];
        // A second burn naming the same intent is not the deposit.
        if (wrong.length === 0 && (d.progress.nonce ?? m.nonce) === m.nonce) return "MATCHED";
        reason = wrong.length ? `MESSAGE_DIFFERS:${wrong.join(",")}` : "SECOND_BURN_FOR_INTENT";
      }
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      reason = error.code === "INTENT_NOT_FOUND" ? "UNKNOWN_INTENT" : error.code;
    }
    await store.quarantine(`cctp:${m.sourceDomain}:${m.nonce === "0".repeat(64) ? createHash("sha256").update(message).digest("hex") : m.nonce}`, reason, {
      message, hookRecipient: recipient, hookTrailer: trailer, amountCctpAtoms: m.body.amount, sender: m.body.messageSender,
    });
    return "QUARANTINED";
  }

  return { store, createDeposit, markReady, approveCall, issueBurn, submitBurn, recordSourceTx, confirmSource, pollAttestation, relayMint,
    recordDepositTx, confirmCredit, depositedOnChain, finalize, recover, retryRecoveries, needsAttention, verifyReceiver, observeTransfers, observeMessage };
}

export type Funding = ReturnType<typeof createFunding>;
