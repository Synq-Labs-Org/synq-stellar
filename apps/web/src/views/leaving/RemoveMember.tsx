/**
 * Removing somebody from a group's chat. There is no way to ask in advance whether it will be refused, so the question
 * comes first and the refusal after. Their money and the signed rules are not touched.
 */
import { useRef, useState } from "react";
import type { RemoveMemberResponse } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../../lib/api.ts";
import { REMOVAL_REFUSED, removeMember } from "../../lib/leaving.ts";
import { explain } from "../../lib/messages.ts";
import { useOnline } from "../../lib/online.ts";
import { alone, ELSEWHERE_BUSY, useOnce } from "./once.ts";
import { Foot, Question, Safe, Status } from "./parts.tsx";
import * as say from "./words.ts";

type Step =
  | { at: "asking" } | { at: "sending" } | { at: "looking" }
  | { at: "refused"; why: RemoveMemberResponse["why"] }
  | { at: "failed"; code: string }
  | { at: "unknown" } | { at: "gone" } | { at: "elsewhere" };

export function RemoveMember({ groupId, userId, name, chatId, onRemoved, onClose }: {
  groupId: string; userId: string; name: string;
  /** The direct chat with them, where they are a contact. */
  chatId: string | null;
  /** The server said they are out. */
  onRemoved: () => void;
  onClose: () => void;
}) {
  const [step, setStep] = useState<Step>({ at: "asking" });
  const online = useOnline();
  const once = useOnce();
  const key = useRef(crypto.randomUUID());

  /** After a lost answer: reads who is in, and sends nothing. */
  const look = () => once(async () => {
    setStep({ at: "looking" });
    try {
      const { members } = await api("getGroup", { params: { id: groupId } });
      if (!members.some((m) => m.userId === userId)) return onRemoved();
      key.current = crypto.randomUUID();
      setStep({ at: "asking" });
    } catch {
      setStep({ at: "unknown" });
    }
  });

  const remove = () => once(async () => {
    const outcome = await alone(`sync-remove:${groupId}:${userId}`, async () => {
      setStep({ at: "sending" });
      try {
        // Somebody else may have done it since the question opened.
        const { members } = await api("getGroup", { params: { id: groupId } });
        if (!members.some((m) => m.userId === userId)) return setStep({ at: "gone" });
      } catch (failure) {
        return setStep({ at: "failed", code: failure instanceof ApiFailure ? failure.code : "CLIENT" });
      }
      try {
        const answer = await removeMember(groupId, userId, key.current);
        if (answer.removed) return onRemoved();
        key.current = crypto.randomUUID();
        setStep({ at: "refused", why: answer.why });
      } catch (failure) {
        if (!(failure instanceof ApiFailure && failure.refused)) return setStep({ at: "unknown" });
        if (failure.code === "RESOURCE_NOT_FOUND") return setStep({ at: "gone" });
        setStep({ at: "failed", code: failure.code });
      }
    });
    if (outcome === ELSEWHERE_BUSY) setStep({ at: "elsewhere" });
  });

  const done = (words = "OK") => <Foot><button type="button" data-safe="" className="q-safe-button" onClick={onClose}>{words}</button></Foot>;
  const title = step.at === "refused" ? say.refusedTitle(name) : step.at === "unknown" ? say.UNKNOWN_TITLE
    : step.at === "failed" ? say.UNREAD_TITLE : say.removeTitle(name);
  const sending = step.at === "sending";

  return (
    <Question title={title} step={sending ? "asking" : step.at} onClose={onClose} locked={sending}>
      {(step.at === "asking" || sending) && <>
        <p>{say.removeWhat(name)}</p>
        <Safe>{say.NO_MONEY_REMOVE}</Safe>
        {!online && <p role="status">{say.OFFLINE}</p>}
        {sending && <p role="status">Removing…</p>}
        <Foot>
          <button type="button" data-safe="" className="q-safe-button" onClick={onClose} disabled={sending}>Keep</button>
          <button type="button" className="q-danger" disabled={sending || !online} onClick={() => void remove()}><span>Remove <bdi>{name}</bdi></span></button>
        </Foot>
      </>}
      {step.at === "looking" && <><Status>Looking</Status>{done("Close")}</>}
      {step.at === "refused" && <>
        <ul className="q-rows">
          {step.why.map((why) => (
            <li key={why}>
              <span>{REMOVAL_REFUSED[why]}<small>{say.WHAT_TO_DO[why]}</small></span>
              {why === "NAMED_IN_RULES" && <a href={`#/g/${groupId}/mandate`} onClick={onClose}>Decisions</a>}
              {why === "HOLDS_SOMETHING" && chatId && <a href={`#/people/chat/${chatId}`} onClick={onClose}>Message</a>}
            </li>
          ))}
        </ul>
        <Safe>{say.REFUSED_SAFE}</Safe>
        {done()}
      </>}
      {step.at === "failed" && <>
        <p role="alert">{explain(step.code)}</p>
        <Safe>{say.NOTHING_CHANGED}</Safe>
        <Foot>
          <button type="button" data-safe="" className="q-safe-button" onClick={() => setStep({ at: "asking" })}>Try again</button>
          <button type="button" className="q-quiet" onClick={onClose}>Close</button>
        </Foot>
      </>}
      {step.at === "unknown" && <>
        <p role="alert">{say.UNKNOWN_REMOVE}</p>
        <Foot>
          <button type="button" data-safe="" className="q-safe-button" onClick={() => void look()}>Look again</button>
          <button type="button" className="q-quiet" onClick={onClose}>Close</button>
        </Foot>
      </>}
      {step.at === "gone" && <><p role="status">{say.alreadyGone(name)}</p>{done()}</>}
      {step.at === "elsewhere" && <><p role="status">{say.ELSEWHERE}</p>{done()}</>}
    </Question>
  );
}
