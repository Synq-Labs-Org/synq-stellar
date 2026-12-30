/**
 * Follows one arrival from the burn to its end: source receipt, attestation, claim, mint, then credit or recovery.
 * Every step starts from the database and the chain, so it can stop anywhere and be run again, by two processes at once.
 * A send is keyed, the pipeline never sends twice for one key, and an unsettled one is only looked up by its hash.
 * No pair flag is read here: an arrival already begun is followed and recovered with every flag off.
 */
import { Refusal } from "@sync-stellar/domain";
import { ARRIVAL_RECEIVER, DEPOSIT_RECEIVER_CODE_HASH, decodeMessage, type ArrivalCreditRecord, type AttestationSource, type Hex } from "@sync-stellar/plugin-cctp";
import type { SourcePort } from "../ports.ts";
import { arrivalFinalized, arrivalRecovered } from "./events.ts";
import { arrivalAsset, type ArrivalIntent } from "./model.ts";
import type { ArrivalChainPort } from "./ports.ts";
import { createArrivalFundingService } from "./service.ts";
import type { ArrivalDatabaseStore, ArrivalRow, ArrivalSource } from "./store.ts";

export interface ArrivalFollowerDeps {
  readonly store: ArrivalDatabaseStore;
  readonly chain: ArrivalChainPort & { mintTx?(nonce: string, fromLedger: number): Promise<string | null> };
  readonly source: Pick<SourcePort, "receipt">;
  readonly attestations: AttestationSource;
  /** Told of a credit until it returns without throwing, so it must take the same one again. */
  readonly onCredit?: (arrival: ArrivalRow, credit: ArrivalCreditRecord) => Promise<void>;
  /**
   * Told when a receiver paid its recipient although nothing may be credited (anyone can call finalize before the
   * deadline), with that transaction. As `onCredit`: until it returns without throwing.
   */
  readonly onUncredited?: (arrival: ArrivalRow, txHash: string) => Promise<void>;
}

/** Sends of one call that the chain refused before this stops trying as often. It never stops for good. */
const MANY = 8;
const SLOW = 3600;

const codeOf = (error: unknown): string => (error instanceof Refusal ? error.code : "PROVIDER_ERROR");
const failed = (state: string): boolean => state === "REJECTED" || state === "FAILED";

export function createArrivalFollower(deps: ArrivalFollowerDeps) {
  const { store, chain } = deps;
  const service = createArrivalFundingService({ chain, store });

  /** Moves one burn as far towards its mint as it can go. Returns what stopped it, or null. */
  async function step(arrival: ArrivalRow, s: ArrivalSource): Promise<string | null> {
    const id = arrival.intent.id;
    const tx = `0x${s.sourceTx}` as const;
    if (s.state === "SUBMITTED") {
      const receipt = await deps.source.receipt(tx, arrival.intent.sourceDomain);
      if (!receipt) return "SOURCE_PENDING";
      if (receipt.status !== "success") {
        await store.rejected(id, s.sourceTx, "SOURCE_TX_REVERTED");
        return null;
      }
      try {
        const { sourceMessage } = await service.confirmSource(id, receipt);
        if (!(await store.sent(id, s.sourceTx, sourceMessage))) return null;
        s = { ...s, state: "SENT", sourceMessage };
      } catch (error) {
        if (!(error instanceof Refusal && ["SOURCE_TX_DOES_NOT_MATCH_INTENT", "SOURCE_TX_HAS_NO_MESSAGE"].includes(error.code))) throw error;
        await store.rejected(id, s.sourceTx, error.code);
        return null;
      }
    }
    if (s.state === "SENT") {
      const answer = await deps.attestations.poll(arrival.intent.sourceDomain, tx);
      if (answer.status === "rate_limited") return "CCTP_ATTESTATION_RATE_LIMITED";
      if (answer.status === "pending") return "ATTESTATION_PENDING";
      const ledger = await chain.latestLedger();
      const sourceMessage = s.sourceMessage as Hex;
      const attested = await service.verifyAttestations(id, sourceMessage, answer.messages, ledger);
      const { outcome } = await service.claimArrival(id, sourceMessage, attested, ledger, tx, "worker");
      if (outcome.action === "REFUSED") return outcome.reason;
      const nonce = decodeMessage(attested.message).nonce;
      await store.claimed(id, s.sourceTx, attested.message, attested.attestation, nonce, ledger);
      s = { ...s, state: "CLAIMED", message: attested.message, attestation: attested.attestation, nonce, claimLedger: ledger };
    }
    if (s.state !== "CLAIMED") return null;
    const nonce = s.nonce!;
    const domain = arrival.intent.sourceDomain;
    if (await chain.isNonceUsed(nonce)) {
      // Minted already, by us or by anyone. It is never sent again; only its transaction is looked for.
      let destination = await store.getDestinationTx(domain, nonce);
      for (let attempt = 0; !destination && attempt <= s.mintAttempts; attempt++) {
        destination = await chain.confirmedTx(`cctp-mint:${domain}:${nonce}${attempt > 0 ? `:${attempt}` : ""}`);
      }
      destination ??= (await chain.mintTx?.(nonce, s.claimLedger!)) ?? null;
      // A receiver is read by its balance and events. An account is credited from the mint's own transaction.
      if (!destination && arrival.intent.destination.type === "ACCOUNT") return "RECONCILIATION_REQUIRED";
      await store.minted(id, s.sourceTx, destination);
      return null;
    }
    const sent = await service.relayMint(id, s.message as Hex, s.attestation as Hex, s.mintAttempts);
    if (sent.status === "DEST_CONFIRMED") return null;
    if (failed(sent.status)) {
      await store.mintFailed(id, s.sourceTx, s.mintAttempts, `MINT_${sent.status}`);
      return `MINT_${sent.status}`;
    }
    return "MINT_PENDING";
  }

  /** Pays a receiver's recipient or gives the money back. Returns when to look again, or null when nothing is left. */
  async function settleReceiver(arrival: ArrivalRow, sources: ArrivalSource[], intent: ArrivalIntent): Promise<{ at: number | null; note: string | null }> {
    if (intent.destination.type !== "RECEIVER") return { at: null, note: null };
    const now = chain.now();
    const { address, expiresAt } = intent.destination;
    const claims = await store.claims(intent.id);
    // The claim waiting for its credit, or made it: a second burn's claim only ever recovers.
    const claim = claims.find((c) => c.state !== "RECOVERY_REQUIRED") ?? claims[0];
    if (!claim) return { at: await orphan(arrival, now), note: null };
    const ledgers = sources.flatMap((s) => (s.claimLedger === null ? [] : [s.claimLedger]));
    const from = ledgers.length ? Math.min(...ledgers) : undefined;
    const result = await service.settleDestination(intent.id, claim.nonce, "0".repeat(64), "worker", arrival.recoverAttempts, arrival.finalizeAttempts, from);
    let note: string | null = null;
    if (failed(result.status)) {
      // A recovery answer carries atoms; a finalize one does not.
      await store.attemptFailed(intent.id, "atoms" in result ? "recover" : "finalize", "atoms" in result ? arrival.recoverAttempts : arrival.finalizeAttempts);
      note = `SEND_${result.status}`;
    }
    const balance = await chain.balance(arrivalAsset, address);
    const credit = await store.getCredit(claim.claimId);
    const recovered = await store.recoveries(intent.id);
    const info = await chain.receiverInfo(address);
    if (info.finalized && claims.every((c) => c.state === "RECOVERY_REQUIRED")) {
      // The receiver paid although no claim of this arrival may be credited: anyone can call finalize before the deadline.
      await store.quarantine(`arrival:${intent.id}:paid`, "PAID_WITHOUT_CLAIM", { arrivalId: intent.id, claimId: intent.claimId });
      if (deps.onUncredited) {
        const group = intent.kind === "GROUP" ? { recipient: intent.destination.recipient } : undefined;
        const paid = (await chain.events([address], from)).find((e) => arrivalFinalized(e, address, group) !== null);
        // Not yet readable, or not yet taken: asked again.
        const told = paid ? await deps.onUncredited(arrival, paid.txHash.toLowerCase()).then(() => true, () => false) : false;
        if (!told) return { at: now + 60, note: "PAID_WITHOUT_CLAIM" };
      }
      return { at: balance > 0n ? now + 60 : null, note: "PAID_WITHOUT_CLAIM" };
    }
    if (balance > 0n) {
      const retries = Math.max(arrival.recoverAttempts, arrival.finalizeAttempts);
      if (result.status === "RECOVERY_PENDING_EXPIRY") return { at: expiresAt, note };
      return { at: now + (retries >= MANY ? SLOW : 30), note };
    }
    if (credit || recovered.length) return { at: null, note };
    // Claimed, nothing held and nothing seen to have left: not minted yet, or the node has not caught up.
    if (result.status === "RECOVERY_PENDING_EXPIRY") return { at: expiresAt, note };
    return { at: now + 60, note };
  }

  /** Money that arrived for a burn nobody named: after the deadline it goes back like any other. */
  async function orphan(arrival: ArrivalRow, now: number): Promise<number | null> {
    const d = arrival.intent.destination;
    if (d.type !== "RECEIVER") return null;
    if (now < d.expiresAt) return d.expiresAt;
    const info = await chain.receiverInfo(d.address);
    const group = arrival.intent.kind === "GROUP" ? { recovery: arrival.intent.recovery } : undefined;
    if (!info.exists || info.codeHash !== (group ? DEPOSIT_RECEIVER_CODE_HASH : ARRIVAL_RECEIVER.codeHash)) return null;
    /** Writes down every recovery the receiver reports, including one sent just before this process stopped. */
    const record = async () => {
      for (const e of await chain.events([d.address])) {
        const r = arrivalRecovered(e, d.address, group);
        if (r) await store.orphanRecovery(arrival.intent.id, e.txHash.toLowerCase(), r.amount, r.recovery);
      }
    };
    await record();
    if ((await chain.balance(arrivalAsset, d.address)) <= 0n) return null;
    const attempt = arrival.recoverAttempts;
    const result = await chain.execute({
      contract: d.address, fn: "recover", args: [], groupId: null, kind: "RECEIVER_RECOVER",
      actionKey: `arrival-recover:${arrival.intent.id}:${await store.recoveryCount(arrival.intent.id)}:${attempt}`,
    });
    if (failed(result.state)) await store.attemptFailed(arrival.intent.id, "recover", attempt);
    await record();
    return now + (attempt >= MANY ? SLOW : 30);
  }

  /** A person paid directly: the credit is the forwarder's event in the mint's transaction. */
  async function settleAccount(arrival: ArrivalRow, sources: ArrivalSource[]): Promise<{ at: number | null; note: string | null }> {
    const claim = (await store.claims(arrival.intent.id)).find((c) => c.state === "CLAIMED");
    if (!claim) return { at: null, note: null };
    const source = sources.find((s) => s.nonce === claim.nonce && s.state === "MINTED" && s.destinationTx !== null);
    if (!source) return { at: chain.now() + 30, note: null };
    await service.settleDestination(arrival.intent.id, claim.nonce, source.destinationTx!, "worker", 0, 0, source.claimLedger!);
    return { at: null, note: null };
  }

  /** One pass over one arrival. */
  async function advance(id: string): Promise<{ note: string | null; next: number | null }> {
    let arrival = await store.byId(id);
    if (!arrival) return { note: null, next: null };
    const intent = arrival.intent;
    let note: string | null = null;
    const read = await store.sources(id);
    for (const s of read) {
      try {
        note = (await step(arrival, s)) ?? note;
      } catch (error) {
        note = codeOf(error);
      }
    }
    const sources = await store.sources(id);
    const pending = sources.filter((s) => s.state === "SUBMITTED" || s.state === "SENT" || s.state === "CLAIMED");
    let at: number | null = null;
    try {
      arrival = (await store.byId(id))!;
      const settled = intent.destination.type === "RECEIVER" ? await settleReceiver(arrival, sources, intent) : await settleAccount(arrival, sources);
      at = settled.at;
      note = settled.note ?? note;
    } catch (error) {
      note = codeOf(error);
      at = chain.now() + 30;
    }
    if (pending.length) {
      // Quickly at first, then less often the longer it takes.
      const age = chain.now() - Math.floor(arrival.createdAt.getTime() / 1000);
      const stuck = pending.every((s) => s.mintAttempts >= MANY);
      const soon = chain.now() + (stuck ? SLOW : note === "CCTP_ATTESTATION_RATE_LIMITED" ? 300 : Math.min(300, Math.max(5, Math.floor(age / 20))));
      at = at === null ? soon : Math.min(at, soon);
    }
    const credit = await store.getCredit(intent.claimId);
    if (credit && deps.onCredit && (await store.claims(id)).some((c) => c.state === "CREDITED")) {
      try {
        await deps.onCredit(arrival, credit);
      } catch (error) {
        note = codeOf(error);
        at = Math.min(at ?? Number.MAX_SAFE_INTEGER, chain.now() + 60);
      }
    }
    await store.schedule(id, at, note, read.map((s) => s.sourceTx));
    return { note, next: at };
  }

  /** Everything due, one at a time. One arrival that fails never stops the others. */
  async function tick(limit = 20): Promise<number> {
    const ids = await store.due(limit, chain.now());
    for (const id of ids) await advance(id).catch(() => {});
    return ids.length;
  }

  return { advance, tick };
}

export type ArrivalFollower = ReturnType<typeof createArrivalFollower>;
