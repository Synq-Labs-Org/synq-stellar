/**
 * Everything an approval of these groups does, and no look. One request is prepared per round, checked against the screen,
 * and only then offered to the passkey. A signature is sent once; after a lost answer only the same request with the same
 * key is asked about again, and nothing is called done until the server reports the ledger's result. `Approval` and
 * `ApprovalSheet` are two views of this. A new view adds no check and leaves none out.
 */
import { useEffect, useRef, useState } from "react";
import type { AssetOperation, OperationKind, PrivateCallRequest, SubmitSignatureRequest, Transaction } from "@sync-stellar/schemas";
import { api, ApiFailure, preparingWith, type SigningPick } from "../../lib/api.ts";
import { useNow, useResource } from "../../lib/hooks.ts";
import { dateTime } from "../../lib/network.ts";
import { useOnline } from "../../lib/online.ts";
import { noteClosedUnsigned, track, untrack, useOperations, unresolved, type TrackedOperation, dropSigned, holdSigned } from "../../lib/operations.ts";
import { assetPins, Refused } from "../../lib/asset-groups-check.ts";
import { checkOperation, type Intent, type Ready, type Where } from "../../lib/asset-groups-operation.ts";
import { NO_TERMS_TEXT, readWritten, type Written } from "../../lib/asset-groups-terms.ts";
import { isPrivateMember, sentState, useMemberSigning } from "../private/member-signing.ts";

const final = (t: Transaction | null): boolean => !!t && (t.finality === "CONFIRMED" || t.finality === "FAILED");
export const NO_FEE = "You pay no network fee. Sync pays it; nothing is taken from you or the group for it.";

/** The result as the server reads it from the ledger, asked again until it is final. */
function useResult(executionId: string | null, known: Transaction | null): Transaction | null {
  const [done, setDone] = useState(final(known));
  const read = useResource(`execution:${executionId}`, async (signal) => {
    if (!executionId || done) return null;
    const result = await api("execution", { params: { id: executionId }, signal });
    if (final(result.transaction)) setDone(true);
    return result;
  }, done ? undefined : 4000);
  const latest = useRef(known);
  if (read.data) latest.current = read.data.transaction;
  // Until a read answers, what the submission itself answered stands.
  return (executionId ? latest.current : null) ?? known;
}

/**
 * A send whose answer was lost has no record to follow here. The server is asked what it holds for that very
 * operation, which is a read and sends nothing. Until it has one, nothing changes: no guess from balances or time.
 */
function useFound(operation: TrackedOperation): void {
  const lost = operation.executionId === null;
  const read = useResource(`operation:${lost ? operation.operationId : ""}`, async (signal) =>
    (lost ? api("operationExecution", { params: { id: operation.operationId }, signal }) : null), lost ? 5000 : undefined);
  useEffect(() => {
    if (lost && read.data) track({ ...operation, executionId: read.data.executionId, transaction: read.data.transaction });
  }, [lost, read.data]);
}

/** What became of a signed operation. Null: no answer yet about whether it was sent. It signs and sends nothing. */
export function useOutcome(operation: TrackedOperation): Transaction | null {
  useFound(operation);
  const transaction = useResult(operation.executionId, operation.transaction);
  // Kept, so that a later action is not warned about one that has ended.
  useEffect(() => {
    if (transaction && final(transaction) && !final(operation.transaction)) track({ ...operation, transaction });
  }, [transaction, operation]);
  return transaction;
}

export type Phase = { at: "review" | "signing" | "sending" | "uncertain" } | { at: "sent"; record: TrackedOperation };

export interface ApprovalRequest {
  /** Also what tells an earlier unfinished approval of the same thing: it must stay the same for the same action. */
  title: string;
  intent: Intent;
  where: Where;
  prepare: (key: string) => Promise<AssetOperation>;
  /** Asked at the press, before the passkey, where the ledger may have moved past what was prepared. Null: go on. */
  still?: () => Promise<{ problem: string; retryable: boolean } | null>;
  /** The same request from a member the group knows by a private address. Without it they cannot sign this here. */
  privately?: PrivateCallRequest | undefined;
}

/** The written terms this approval is about: the listed ones when signing, or the ones being proposed. */
const writtenIn = (intent: Intent): string | null =>
  intent.kind === "APPROVE" ? intent.told.termsText : intent.kind === "PROPOSE" ? intent.terms.termsText ?? NO_TERMS_TEXT : null;

export function useApproval({ title, intent, where, prepare, still, privately }: ApprovalRequest) {
  const [operation, setOperation] = useState<AssetOperation | null>(null);
  const [checked, setChecked] = useState<{ ready: Ready | null; written?: Written | null; problems: string[]; retryable: boolean }>({ ready: null, problems: [], retryable: false });
  const [error, setError] = useState<unknown>(null);
  const [phase, setPhase] = useState<Phase>({ at: "review" });
  const [acknowledged, setAcknowledged] = useState(false);
  const [round, setRound] = useState(0);
  const [moved, setMoved] = useState<string | null>(null);
  /** The passkey the member asked for in place of the one first offered. */
  const pick = useRef<SigningPick | null>(null);
  const now = useNow();
  const online = useOnline();
  const signature = useRef<{ body: SubmitSignatureRequest; key: string } | null>(null);
  const busy = useRef(false);
  /** Set once the view is closed: a passkey answered after that sends nothing. */
  const gone = useRef(false);
  /** While the passkey is being asked for. */
  const asking = useRef(false);
  useEffect(() => {
    gone.current = false;
    // An earlier line about a closed prompt is over once another review is open.
    noteClosedUnsigned(false);
    return () => { gone.current = true; if (asking.current) noteClosedUnsigned(true); };
  }, []);
  const preparing = useRef<{ round: number; request: Promise<AssetOperation> } | null>(null);
  const earlier = useOperations(where.groupId).filter((o) => o.subject === title && unresolved(o) && o.operationId !== operation?.operationId);
  // Known before anything is asked of the server: without pinned code nothing is ever signed.
  const off = assetPins() === null;
  const [mine, setMine] = useState(false);

  const failedCheck = (failure: unknown) => setChecked({
    ready: null,
    problems: failure instanceof Refused ? failure.problems : ["What the server sent cannot be read, so nothing is signed."],
    retryable: failure instanceof Refused && failure.retryable,
  });

  useEffect(() => {
    let live = true;
    setOperation(null);
    setChecked({ ready: null, problems: [], retryable: false });
    setError(null);
    setPhase({ at: "review" });
    if (mine) return;
    // One prepare per round, also when React runs the effect twice.
    preparing.current = preparing.current?.round === round ? preparing.current : { round, request: preparingWith(pick.current, () => prepare(crypto.randomUUID())) };
    preparing.current.request.then(async (o) => {
      if (!live) return;
      setOperation(o);
      try {
        if (pick.current && o.credentialId !== pick.current.credentialId) throw new Refused(["The request names another passkey than the one you chose."]);
        const ready = await checkOperation(o, intent, where);
        // Read before the passkey is offered: nobody can press while the words they sign are still missing from the screen.
        const written = ready.terms ? await readWritten(writtenIn(intent), ready.terms.termsHash) : null;
        if (written?.kind === "MISSING" || written?.kind === "CHANGED") throw new Refused(["The written terms are not the ones the rules refer to."]);
        if (live) setChecked({ ready, written, problems: [], retryable: false });
      } catch (failure) {
        if (live) failedCheck(failure);
      }
    }, (e: unknown) => {
      if (!live) return;
      if (privately && isPrivateMember(e)) setMine(true);
      else setError(e);
    });
    return () => { live = false; };
  }, [round]);

  const member = useMemberSigning({
    groupId: where.groupId, request: privately, intent, round, on: mine,
    prepared: (o, made) => {
      setOperation(o);
      void (async () => {
        const written = made.terms ? await readWritten(writtenIn(intent), made.terms.termsHash) : null;
        if (written?.kind === "MISSING" || written?.kind === "CHANGED") throw new Refused(["The written terms are not the ones the rules refer to."]);
        // Nothing to sign here: the wallet signs when it sends.
        const ready: Ready = { exact: made.exact, facts: [], ...(made.terms ? { terms: made.terms } : {}), sign: async () => ({} as SubmitSignatureRequest) };
        setChecked({ ready, written, problems: [], retryable: false });
      })().catch(failedCheck);
    },
    refused: (failure) => { if (failure instanceof Refused) failedCheck(failure); else setError(failure); },
  });

  async function send(op: AssetOperation, again = false): Promise<void> {
    const { body, key } = signature.current!;
    setPhase({ at: "sending" });
    setError(null);
    // The kinds added for these groups are not in the shared list; the stored record only needs the words.
    const record = { operationId: op.operationId, groupId: op.groupId, kind: op.kind as OperationKind, subject: title, at: new Date().toISOString() };
    // Recorded before the answer: a page reopened while it is on its way must not read as nothing sent.
    if (!again) track({ ...record, executionId: null, transaction: null });
    if (mine) {
      try {
        await member.send(op.operationId);
        const sent = { ...record, executionId: null, transaction: sentState(undefined, op.operationId) };
        track(sent);
        setPhase({ at: "sent", record: sent });
      } catch (failure) {
        untrack(op.operationId);
        if (failure instanceof Refused) failedCheck(failure);
        else setError(failure);
        setPhase({ at: "review" });
      }
      return;
    }
    holdSigned(op.operationId, { ...signature.current!, expiresAt: op.expiresAt });
    try {
      const result = await api("submitSignature", { params: { id: op.operationId }, body, key });
      const sent = { ...record, executionId: result.executionId, transaction: result.transaction };
      track(sent);
      dropSigned(op.operationId);
      setPhase({ at: "sent", record: sent });
    } catch (failure) {
      setError(failure);
      if (!again && failure instanceof ApiFailure && failure.refused) {
        untrack(op.operationId);
        dropSigned(op.operationId);
        setPhase({ at: "review" });
      } else setPhase({ at: "uncertain" });
    }
  }

  const expired = !!operation && !(Date.parse(operation.expiresAt) > now);
  const blocked = off || !checked.ready || expired || !online || phase.at !== "review" || (earlier.length > 0 && !acknowledged);

  /** The passkey, then the one sending. Does nothing while anything blocks it, whatever a view shows. */
  async function approve(): Promise<void> {
    if (blocked || !operation || !checked.ready || busy.current) return;
    busy.current = true;
    try {
      setError(null);
      setPhase({ at: "signing" });
      const stop = still ? await still() : null;
      // Left while the ledger was asked: then no passkey is asked for.
      if (gone.current) return;
      if (stop) {
        if (stop.retryable) setChecked({ ready: null, problems: [stop.problem], retryable: true });
        else setMoved(stop.problem);
        setPhase({ at: "review" });
        return;
      }
      try {
        // `sign` checks again at this moment.
        asking.current = true;
        signature.current = { body: await checked.ready.sign(), key: crypto.randomUUID() };
      } catch (failure) {
        if (failure instanceof Refused) setChecked({ ready: null, problems: failure.problems, retryable: failure.retryable });
        else setError(failure);
        setPhase({ at: "review" });
        return;
      } finally {
        asking.current = false;
      }
      // Closed while the passkey was asked for: the member walked away from it.
      if (!gone.current) await send(operation);
    } finally {
      busy.current = false;
    }
  }

  /** After a lost answer: asks again about this same request, with this same signature and key. */
  async function askAgain(): Promise<void> {
    if (phase.at !== "uncertain" || !online || !operation || busy.current) return;
    busy.current = true;
    try { await send(operation, true); } finally { busy.current = false; }
  }

  /** Another request, only while nothing has been signed or sent: to try again, or once this one has expired. */
  const newRound = () => { if (phase.at === "review" && !busy.current) setRound((r) => r + 1); };

  const deadline = operation?.consent.deadline;
  const exact: [string, string][] = !operation ? [] : checked.ready?.exact.length ? checked.ready.exact : [
    ["Contract", operation.invocation.contract], ["Function", operation.invocation.function],
    ...operation.invocation.args.map((a) => [`${a.name} (${a.type})`, a.value] as [string, string]),
  ];

  // What was sent from the private address is followed in the wallet, which keeps it across a reload.
  const followed = mine && phase.at === "sent" ? sentState(member.action, phase.record.operationId) : null;
  const shown: Phase = followed && phase.at === "sent" ? { at: "sent", record: { ...phase.record, transaction: followed } } : phase;
  useEffect(() => {
    if (shown.at === "sent" && followed && final(followed)) track(shown.record);
  }, [followed?.finality]);

  return {
    /** Signed by this device with the private address, not by a passkey. */
    privately: mine,
    /** Set where this device cannot sign for them: said, with the way on. */
    away: member.away,
    operation,
    ready: checked.ready,
    /** For rules: the written terms, already checked against the bytes that will be signed. */
    written: checked.written ?? null,
    problems: checked.problems,
    retryable: checked.retryable,
    /** What `still` found at the press: this request is for something that is no longer so. */
    moved,
    error,
    phase: shown,
    off,
    online,
    now,
    expired,
    blocked,
    /** Seconds left before this request expires. */
    secondsLeft: operation ? Math.max(0, Math.round((Date.parse(operation.expiresAt) - now) / 1000)) : 0,
    /** What the check itself read from the signed bytes, the deadline and the fee, to put under the screen's own words. */
    facts: [
      ...(checked.ready?.facts ?? []),
      ...(deadline ? [["Must happen by", dateTime(deadline)] as const] : []),
      ["Network fee", NO_FEE] as const,
    ] as readonly (readonly [string, string])[],
    exact,
    groupContract: where.group.contracts.find((c) => c.role === "vault")?.address,
    /** The exact details stand open when a check fails. */
    showExact: checked.problems.length > 0 && !off,
    earlier: earlier.length > 0,
    acknowledged,
    setAcknowledged,
    /** While the passkey or the answer is awaited it cannot be closed. */
    locked: phase.at === "signing" || phase.at === "sending",
    otherPasskey: phase.at === "review" && operation?.credentialId && !off ? {
      used: operation.credentialId,
      pick: (credentialId: string) => {
        if (busy.current) return;
        pick.current = { credentialId, replaces: operation.operationId };
        setRound((r) => r + 1);
      },
    } : null,
    approve,
    askAgain,
    newRound,
  };
}
export type ApprovalState = ReturnType<typeof useApproval>;
