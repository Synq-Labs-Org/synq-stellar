/**
 * One signed action on a goal, from the press to the ledger. The server prepares; this app checks the request against
 * what is on screen (lib/goals-check.ts) before the passkey sees it. A signature is sent once: after a lost answer only
 * the same request with the same key is asked about again, and nothing is called done until the ledger says so.
 */
import { useEffect, useRef, useState } from "react";
import type { GoalOperation, SubmitSignatureRequest } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../../lib/api.ts";
import { checkGoalOperation, type Asked } from "../../lib/goals-check.ts";
import { refusalWords } from "../../lib/goals.ts";
import { explain } from "../../lib/messages.ts";
import { passkeyError, signPrepared, type Signable } from "../../lib/signing.ts";

export type Step = "preparing" | "passkey" | "sending";
export type FlowState =
  | { at: "idle" }
  | { at: "busy"; step: Step }
  /** Prepared and checked, waiting for one more press: somebody chosen by name has an address only the request shows. */
  | { at: "review"; operation: GoalOperation }
  | { at: "failed"; text: string; error?: unknown }
  /** Sent or perhaps sent, and the ledger has not answered. */
  | { at: "unsure"; checking: boolean }
  | { at: "done"; goalId: string; txHash: string | null };

export interface Request {
  /** The server's answer, and what was asked of it as this app knows it: the one is checked against the other. */
  prepare: (key: string) => Promise<{ operation: GoalOperation; asked: Asked }>;
  /** Show what was prepared and wait for a second press before the passkey. */
  review?: boolean;
}

export function failureWords(error: unknown): string {
  const passkey = passkeyError(error);
  if (passkey) return passkey;
  // The wake sheet has opened over this one (views/safety); what stays behind it must still be true once it is awake.
  if (error instanceof ApiFailure && error.code === "RESTORE_NEEDED") return "Old data had to be woken first. Nothing was sent. Once it is awake, approve your step again.";
  if (error instanceof ApiFailure) return refusalWords(error.field) ?? explain(error.code);
  return "It did not go through.";
}

interface Sent { operation: GoalOperation; body: SubmitSignatureRequest; key: string; executionId: string | null }
/**
 * What was sent and has no answer, by goal (or by group for a new one), for as long as the page is open: a sheet closed
 * and opened again still says so instead of offering the button. In memory only, so no signature is stored.
 */
const unanswered = new Map<string, Sent>();

/**
 * `held`: the server says one of this kind was sent and has no answer, which holds after a reload and on another device.
 * It is the truth; what this page remembers only lets it ask again with the same signature.
 */
export function useGoalFlow(scope: string, onDone: (goalId: string) => void, held = false, recheck: () => void = () => {}) {
  const [state, setState] = useState<FlowState>(() => (unanswered.has(scope) ? { at: "unsure", checking: false } : { at: "idle" }));
  const busy = useRef(false);
  const gone = useRef(false);
  const waiting = useRef<{ signable: Signable; operation: GoalOperation } | null>(null);
  const sent = useRef<Sent | null>(unanswered.get(scope) ?? null);
  const forget = () => {
    unanswered.delete(scope);
    sent.current = null;
  };
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    gone.current = false;
    return () => { gone.current = true; };
  }, []);

  const finish = (goalId: string, txHash: string | null) => {
    forget();
    setState({ at: "done", goalId, txHash });
    done.current(goalId);
  };
  const settle = (finality: string, txHash: string | null, goalId: string) => {
    if (finality === "CONFIRMED") return finish(goalId, txHash);
    if (finality === "FAILED") {
      forget();
      return setState({ at: "failed", text: "The network refused it. Nothing moved." });
    }
    setState({ at: "unsure", checking: false });
  };

  async function submit() {
    const request = sent.current!;
    try {
      const result = await api("submitSignature", { params: { id: request.operation.operationId }, body: request.body, key: request.key });
      request.executionId = result.executionId;
      settle(result.transaction.finality, result.transaction.txHash, request.operation.goalId);
    } catch (error) {
      if (error instanceof ApiFailure && error.refused) {
        forget();
        setState({ at: "failed", text: failureWords(error), error });
      } else setState({ at: "unsure", checking: false });
    }
  }

  async function approve(signable: Signable, operation: GoalOperation) {
    setState({ at: "busy", step: "passkey" });
    const body = await signPrepared(signable);
    // A sheet closed while the passkey prompt was up sends nothing.
    if (gone.current) return;
    sent.current = { operation, body, key: crypto.randomUUID(), executionId: null };
    unanswered.set(scope, sent.current);
    setState({ at: "busy", step: "sending" });
    await submit();
  }

  async function guarded(work: () => Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    try {
      await work();
    } catch (error) {
      setState({ at: "failed", text: failureWords(error), error });
      // What refused it may be something this screen has not seen yet.
      if (error instanceof ApiFailure && error.field === "StillChecking") recheck();
    } finally {
      busy.current = false;
    }
  }

  // Settled meanwhile and nothing of this page's own waiting: the button is back.
  const shown: FlowState = held && (state.at === "idle" || state.at === "failed") ? { at: "unsure", checking: false } : state;
  return {
    state: shown,
    start: (request: Request) => guarded(async () => {
      // While one is unanswered, no other is started.
      if (sent.current) return;
      setState({ at: "busy", step: "preparing" });
      const { operation, asked } = await request.prepare(crypto.randomUUID());
      const signable = await checkGoalOperation(operation, asked);
      if (gone.current) return;
      if (request.review) {
        waiting.current = { signable, operation };
        return setState({ at: "review", operation });
      }
      await approve(signable, operation);
    }),
    confirm: () => guarded(async () => {
      const ready = waiting.current;
      if (ready) await approve(ready.signable, ready.operation);
    }),
    checkAgain: () => guarded(async () => {
      const request = sent.current;
      if (!request) return recheck();
      setState({ at: "unsure", checking: true });
      if (!request.executionId) return submit();
      const result = await api("execution", { params: { id: request.executionId } }).catch(() => null);
      if (!result) return setState({ at: "unsure", checking: false });
      settle(result.transaction.finality, result.transaction.txHash, request.operation.goalId);
    }),
    reset: () => {
      if (sent.current) return;
      waiting.current = null;
      setState({ at: "idle" });
    },
  };
}
export type Flow = ReturnType<typeof useGoalFlow>;
