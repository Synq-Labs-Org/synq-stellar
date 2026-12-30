/**
 * Leaving a group's chat. The server is asked what leaving would meet when the question opens and again when the person
 * confirms; if the answer changed, the new one is shown and nothing is sent. Nothing here moves money. An answer that
 * never came is never read as "left": the person looks again, and nothing is sent a second time by itself.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { LeaveCheckResponse } from "@sync-stellar/schemas";
import { ApiFailure } from "../../lib/api.ts";
import { checkLeave, leaveGroup, RULES_WARNING, STILL_OPEN } from "../../lib/leaving.ts";
import { explain } from "../../lib/messages.ts";
import { useOnline } from "../../lib/online.ts";
import { Icon } from "../../ui/icons.tsx";
import { GoalsStayYours } from "../goals/HeldGoals.tsx";
import { depart } from "./departure.ts";
import { alone, ELSEWHERE_BUSY, useOnce } from "./once.ts";
import { Foot, Glyph, Question, Safe, Status, Warn } from "./parts.tsx";
import * as say from "./words.ts";

type Step =
  | { at: "checking" }
  | { at: "asking"; found: LeaveCheckResponse; changed: boolean }
  | { at: "sending"; found: LeaveCheckResponse }
  | { at: "unread"; code: string }
  | { at: "unknown" }
  | { at: "elsewhere" };

/** The server answers somebody who is not in the group as it answers a stranger. */
const outAlready = (failure: unknown): boolean => failure instanceof ApiFailure && failure.code === "GROUP_NOT_FOUND";
const codeOf = (failure: unknown): string => (failure instanceof ApiFailure ? failure.code : "CLIENT");
const same = (a: LeaveCheckResponse, b: LeaveCheckResponse): boolean =>
  a.rulesNameYou === b.rulesNameYou && [...a.open].sort().join() === [...b.open].sort().join();

export function LeaveGroup({ groupId, name, heir, onClose }: {
  groupId: string; name: string;
  /** Who takes over as maker, when the one leaving made the group and somebody else is in it. */
  heir: string | null;
  onClose: () => void;
}) {
  const [step, setStep] = useState<Step>({ at: "checking" });
  const [ticked, setTicked] = useState(false);
  const online = useOnline();
  const once = useOnce();
  const alive = useRef(true);
  const show = useCallback((next: Step) => { if (alive.current) setStep(next); }, []);
  // One key for this question: asked again about the same request, the server answers as it did.
  const key = useRef(crypto.randomUUID());

  const look = useCallback(async (): Promise<void> => {
    show({ at: "checking" });
    setTicked(false);
    try {
      show({ at: "asking", found: await checkLeave(groupId), changed: false });
    } catch (failure) {
      if (outAlready(failure)) depart(groupId, "left");
      else show({ at: "unread", code: codeOf(failure) });
    }
  }, [groupId, show]);
  useEffect(() => { alive.current = true; void look(); return () => { alive.current = false; }; }, [look]);

  const leave = (seen: LeaveCheckResponse) => once(async () => {
    const outcome = await alone(`sync-leave:${groupId}`, async () => {
      show({ at: "sending", found: seen });
      try {
        const now = await checkLeave(groupId);
        if (!same(seen, now)) { setTicked(false); show({ at: "asking", found: now, changed: true }); return; }
      } catch (failure) {
        if (outAlready(failure)) depart(groupId, "left");
        else show({ at: "unread", code: codeOf(failure) });
        return;
      }
      depart(groupId, "sending");
      try {
        const answer = await leaveGroup(groupId, key.current);
        if (answer.left) { depart(groupId, "left"); return; }
        depart(groupId, null);
        key.current = crypto.randomUUID();
        show({ at: "asking", found: { open: answer.open, rulesNameYou: answer.rulesNameYou }, changed: true });
      } catch (failure) {
        if (failure instanceof ApiFailure && failure.refused) {
          depart(groupId, null);
          if (outAlready(failure)) depart(groupId, "left");
          else show({ at: "unread", code: failure.code });
          return;
        }
        depart(groupId, "unknown");
        show({ at: "unknown" });
      }
    });
    if (outcome === ELSEWHERE_BUSY) show({ at: "elsewhere" });
  });

  const stay = (quiet = false) => (
    <button type="button" data-safe="" className={quiet ? "q-quiet" : "q-safe-button"} onClick={onClose}>Stay</button>
  );
  const offline = !online && <p role="status">{say.OFFLINE}</p>;
  const found = step.at === "asking" || step.at === "sending" ? step.found : null;
  const sending = step.at === "sending";
  const blocked = !!found?.open.length;
  const first = !blocked && found?.rulesNameYou === "FIRST";
  const title = step.at === "unread" ? say.UNREAD_TITLE : step.at === "unknown" ? say.UNKNOWN_TITLE
    : blocked ? say.BLOCKED_TITLE : first ? say.FIRST_TITLE : say.leaveTitle(name);
  const changed = step.at === "asking" && step.changed && <p role="status">{say.CHANGED}</p>;

  return (
    <Question title={title} step={step.at === "sending" ? "asking" : `${step.at}:${title}`} onClose={onClose} locked={sending}>
      {step.at === "checking" && <><Status>{say.CHECKING}</Status><Foot>{stay()}</Foot></>}

      {step.at === "unread" && <>
        <p role="alert">{step.code === "READ_UNAVAILABLE" ? say.UNREAD_LEDGER : explain(step.code)}</p>
        <Safe>{say.NOTHING_CHANGED}</Safe>
        <Foot>
          <button type="button" data-safe="" className="q-safe-button" onClick={() => void look()}>Try again</button>
          <button type="button" className="q-quiet" onClick={onClose}>Stay</button>
        </Foot>
      </>}

      {step.at === "unknown" && <>
        <p role="alert">{say.UNKNOWN_LEAVE}</p>
        <Foot>
          {/* Looking reads; it sends nothing. Still in the group, the question is asked afresh. */}
          <button type="button" data-safe="" className="q-safe-button" onClick={() => { key.current = crypto.randomUUID(); depart(groupId, null); void look(); }}>Look again</button>
          <button type="button" className="q-quiet" onClick={onClose}>Close</button>
        </Foot>
      </>}

      {step.at === "elsewhere" && <><p role="status">{say.ELSEWHERE}</p><Foot>{stay()}</Foot></>}

      {found && blocked && <>
        {changed}
        <ul className="q-rows">
          {found.open.map((what) => (
            <li key={what}>
              <span>{STILL_OPEN[what]}</span>
              {what === "SHARES" ? <a href={`#/g/${groupId}/vault?leave`} onClick={onClose}>Take out</a>
                : what === "WITHDRAWAL" ? <a href={`#/g/${groupId}/vault`} onClick={onClose}>See it</a>
                  : <span className="q-wait"><Glyph name="clock" size={16} />Waiting</span>}
            </li>
          ))}
        </ul>
        <Safe>{say.MONEY_STAYS}</Safe>
        <Foot>
          <button type="button" className="q-safe-button" onClick={() => void look()}>Check again</button>
          {stay(true)}
        </Foot>
      </>}

      {found && !blocked && <>
        {changed}
        {first ? <Warn>{RULES_WARNING.FIRST}</Warn> : <p>{say.MESSAGES_STAY}</p>}
        {found.rulesNameYou === "IN_FORCE" && <Warn>{RULES_WARNING.IN_FORCE}</Warn>}
        <GoalsStayYours groupId={groupId} onOpen={onClose} />
        {heir && !first && <p className="q-note"><Icon name="up" size={18} /><span>{say.takesOver(heir)}</span></p>}
        <Safe>{say.NO_MONEY_LEAVE}</Safe>
        {first && <label className="q-tick"><input type="checkbox" checked={ticked} disabled={sending} onChange={(e) => setTicked(e.target.checked)} />{say.FIRST_TICK}</label>}
        {offline}
        {sending && <p role="status">Leaving…</p>}
        <Foot>
          {stay()}
          <button type="button" className="q-danger" disabled={sending || !online || (first && !ticked)} onClick={() => void leave(found)}>Leave group</button>
        </Foot>
      </>}
    </Question>
  );
}
