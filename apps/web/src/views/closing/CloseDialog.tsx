/**
 * Asking to close the account. What is still open is read first; then what closing does is said, and a fresh proof made
 * for this one thing asks for it. An answer that never came is looked up, never taken as yes or no.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { CloseCheck, ClosingStatus } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../../lib/api.ts";
import { explain } from "../../lib/messages.ts";
import { useOnline } from "../../lib/online.ts";
import { login } from "../../lib/signing.ts";
import { ConfirmChange } from "../ConfirmChange.tsx";
import { useOnce } from "../leaving/once.ts";
import { Foot, Glyph, Question, Safe, Status, Warn } from "../leaving/parts.tsx";
import * as say from "./words.ts";
import "./closing.css";

type Step =
  | { at: "checking" }
  | { at: "unread"; code: string }
  | { at: "open"; check: CloseCheck }
  | { at: "before"; check: CloseCheck; problem: string | null }
  | { at: "confirming"; check: CloseCheck }
  | { at: "sending"; check: CloseCheck }
  | { at: "unknown" };

const codeOf = (failure: unknown): string => (failure instanceof ApiFailure ? failure.code : "CLIENT");
const next = (check: CloseCheck, problem: string | null = null): Step =>
  check.open.length ? { at: "open", check } : { at: "before", check, problem };

export function CloseDialog({ confirmWith, passkeyTooNew, onAsked, onClose }: {
  confirmWith: ClosingStatus["confirmWith"];
  passkeyTooNew: boolean;
  onAsked: (status: ClosingStatus) => void;
  onClose: () => void;
}) {
  const [step, setStep] = useState<Step>({ at: "checking" });
  const [erase, setErase] = useState(true);
  const [leaving, setLeaving] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const online = useOnline();
  const once = useOnce();
  const alive = useRef(true);
  const show = useCallback((to: Step) => { if (alive.current) setStep(to); }, []);
  const passkey = confirmWith.includes("PASSKEY");
  const cannot = confirmWith.length === 0 ? say.NO_WAY : passkey && passkeyTooNew ? say.TOO_NEW : null;

  const look = useCallback(async (): Promise<void> => {
    show({ at: "checking" });
    setLeaving(false);
    setUnderstood(false);
    try {
      show(next(await api("closingCheck")));
    } catch (failure) {
      show({ at: "unread", code: codeOf(failure) });
    }
  }, [show]);
  useEffect(() => { alive.current = true; void look(); return () => { alive.current = false; }; }, [look]);

  /** Sends the asking, with the proof already made. */
  const send = async (check: CloseCheck): Promise<void> => {
    show({ at: "sending", check });
    try {
      const answer = await api("askClose", { body: { eraseMessages: erase, understood: true, leftovers: check.leftovers } });
      if (!answer.check) { onAsked(answer.status); return; }
      setLeaving(false);
      setUnderstood(false);
      show(next(answer.check, say.CHANGED));
    } catch (failure) {
      if (failure instanceof ApiFailure && failure.refused) show({ at: "before", check, problem: explain(failure.code) });
      else show({ at: "unknown" });
    }
  };

  const approve = (check: CloseCheck) => once(async () => {
    if (!passkey) { show({ at: "confirming", check }); return; }
    show({ at: "sending", check });
    try {
      const challenge = await api("stepUpChallenge", { body: { step: { action: "CLOSE_ACCOUNT", target: erase ? "ERASE" : "KEEP" } } });
      const signed = await login(challenge);
      if (signed.credential.type !== "ASSERTION") throw new Error("not an assertion");
      await api("stepUpVerify", { body: { challengeId: signed.challengeId, credential: signed.credential } });
    } catch (failure) {
      const problem = failure instanceof ApiFailure && failure.field === "PASSKEY_TOO_NEW" ? say.TOO_NEW : say.NOT_APPROVED;
      show({ at: "before", check, problem });
      return;
    }
    await send(check);
  });

  const lookUp = () => once(async () => {
    try {
      const status = await api("closingStatus");
      if (status.closure) onAsked(status);
      else await look();
    } catch (failure) {
      show({ at: "unread", code: codeOf(failure) });
    }
  });

  const cancel = (quiet = false) => (
    <button type="button" data-safe="" className={quiet ? "q-quiet" : "q-safe-button"} onClick={onClose}>Cancel</button>
  );
  const offline = !online && <p role="status">{say.OFFLINE}</p>;
  const title = step.at === "open" ? say.EMPTY_TITLE : step.at === "checking" || step.at === "unread" || step.at === "unknown" ? say.TITLE : say.BEFORE_TITLE;
  const sending = step.at === "sending";
  const form = step.at === "before" || step.at === "sending" ? step : null;
  const ready = !!form && understood && (!form.check.leftovers.length || leaving) && online && !cannot;

  return (
    <Question title={title} step={step.at === "sending" ? "before" : step.at} onClose={onClose} locked={sending}>
      {step.at === "checking" && <><Status>{say.CHECKING}</Status><Foot>{cancel()}</Foot></>}

      {step.at === "unread" && <>
        <p role="alert">{step.code === "READ_UNAVAILABLE" ? say.UNREAD : explain(step.code)}</p>
        <Foot>
          <button type="button" data-safe="" className="q-safe-button" onClick={() => void look()}>Try again</button>
          <button type="button" className="q-quiet" onClick={onClose}>Cancel</button>
        </Foot>
      </>}

      {step.at === "unknown" && <>
        <p role="alert">{say.UNKNOWN_ASK}</p>
        <Foot>
          <button type="button" data-safe="" className="q-safe-button" onClick={() => void lookUp()}>Look again</button>
          <button type="button" className="q-quiet" onClick={onClose}>Close</button>
        </Foot>
      </>}

      {step.at === "open" && <>
        <ul className="q-rows">
          {step.check.open.map((item) => {
            const row = say.rowOf(item, step.check.open);
            return (
              <li key={`${item.what}:${item.id ?? item.asset ?? ""}`}>
                <span>{row.text}</span>
                {row.link && <a href={row.link.href} onClick={onClose}>{row.link.label}</a>}
              </li>
            );
          })}
        </ul>
        {step.check.stopping?.map((g) => <Warn key={g.id}>{say.stoppingText(g)}</Warn>)}
        <Safe>{say.NEVER_BLOCKS}</Safe>
        <Foot>
          <button type="button" className="q-safe-button" onClick={() => void look()}>Check again</button>
          {cancel(true)}
        </Foot>
      </>}

      {step.at === "confirming" && <ConfirmChange
        step={{ action: "CLOSE_ACCOUNT", target: erase ? "ERASE" : "KEEP" }}
        confirmWith={confirmWith}
        onConfirmed={() => void once(() => send(step.check))}
        onCancel={() => show({ at: "before", check: step.check, problem: null })}
      />}

      {form && <>
        {form.at === "before" && form.problem && <p role="alert">{form.problem}</p>}
        <ul className="q-facts">
          {say.FACTS.map((fact) => <li key={fact}><Glyph name="info" size={16} /><span>{fact}</span></li>)}
        </ul>
        {form.check.stopping?.map((g) => <Warn key={g.id}>{say.stoppingText(g)}</Warn>)}
        <fieldset className="close-choice" disabled={sending}>
          <legend>Your messages</legend>
          {[true, false].map((value) => (
            <label key={String(value)}>
              <input type="radio" name="close-messages" checked={erase === value} onChange={() => setErase(value)} />
              <span>{value ? say.ERASE : say.KEEP}</span>
            </label>
          ))}
        </fieldset>
        {form.check.leftovers.length > 0 && <>
          <Warn>{form.check.leftovers.map(say.leftoverText).join(". ")}.</Warn>
          <label className="q-tick"><input type="checkbox" checked={leaving} disabled={sending} onChange={(e) => setLeaving(e.target.checked)} />{say.LEFT_TICK}</label>
        </>}
        <label className="q-tick"><input type="checkbox" checked={understood} disabled={sending} onChange={(e) => setUnderstood(e.target.checked)} />{say.UNDERSTOOD}</label>
        {cannot && <Warn>{cannot}</Warn>}
        {offline}
        {sending && <p role="status">Asking…</p>}
        <Foot>
          {cancel()}
          <button type="button" className="q-danger" disabled={sending || !ready} onClick={() => void approve(form.check)}>
            {passkey ? "Approve with passkey" : "Continue"}
          </button>
        </Foot>
      </>}
    </Question>
  );
}
