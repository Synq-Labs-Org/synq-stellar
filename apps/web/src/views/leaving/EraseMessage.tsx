/** Erasing the words of one's own message. There is no undo, so the safe button has the keyboard. */
import { useEffect, useState } from "react";
import type { ChatEvent, ChatMessage } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../../lib/api.ts";
import { eraseChatMessage, eraseMessage, isErased } from "../../lib/leaving.ts";
import { explain } from "../../lib/messages.ts";
import { useOnline } from "../../lib/online.ts";
import { Icon } from "../../ui/icons.tsx";
import { aiMayHaveRead } from "./assistant.ts";
import { alone, ELSEWHERE_BUSY, useOnce } from "./once.ts";
import { Foot, Glyph, Question, Status } from "./parts.tsx";
import * as say from "./words.ts";

/** Which message, and where the erased one goes once the server has answered with it. */
export type Erasable = { id: string; seq: string } & (
  | { groupId: string; onErased: (event: ChatEvent) => void }
  | { chatId: string; onErased: (message: ChatMessage) => void }
);

/** How long erasing waits to hear about the AI before it says that its service may hold a copy. */
export const AI_WAIT_MS = 1000;

type Step = { at: "asking" } | { at: "sending" } | { at: "looking" } | { at: "failed"; code: string } | { at: "unknown" } | { at: "elsewhere" };

export function EraseMessage({ message, onClose }: { message: Erasable; onClose: () => void }) {
  const [step, setStep] = useState<Step>({ at: "asking" });
  const online = useOnline();
  const once = useOnce();
  const groupId = "groupId" in message ? message.groupId : null;
  /** Null only for the moment it is being read. What has been said is never taken back by a later answer. */
  const [aiCopy, setAiCopy] = useState<boolean | null>(groupId ? null : false);
  useEffect(() => {
    if (!groupId) return;
    const abort = new AbortController();
    const say = (may: boolean) => { if (!abort.signal.aborted) setAiCopy((was) => was ?? may); };
    const late = setTimeout(() => say(true), AI_WAIT_MS);
    void aiMayHaveRead(groupId, abort.signal).then(say);
    return () => { clearTimeout(late); abort.abort(); };
  }, [groupId]);

  /** Reads the message as the server holds it now, and hands it on if its words are gone. */
  const read = async (): Promise<boolean> => {
    const query = { after: String(BigInt(message.seq) - 1n), limit: "1" };
    if ("groupId" in message) {
      const event = (await api("listMessages", { params: { id: message.groupId }, query })).events.find((e) => e.seq === message.seq);
      if (!event || !isErased(event)) return false;
      message.onErased(event);
    } else {
      const found = (await api("chatMessages", { params: { id: message.chatId }, query })).messages.find((m) => m.seq === message.seq);
      if (!found?.erased) return false;
      message.onErased(found);
    }
    return true;
  };
  const look = () => once(async () => {
    setStep({ at: "looking" });
    try {
      if (await read()) onClose();
      else setStep({ at: "asking" });
    } catch {
      setStep({ at: "unknown" });
    }
  });

  const erase = () => once(async () => {
    const outcome = await alone(`sync-erase:${message.id}`, async () => {
      setStep({ at: "sending" });
      try {
        // Another tab may have erased it since the question opened.
        if (await read()) return onClose();
        if ("groupId" in message) message.onErased(await eraseMessage(message.groupId, message.id));
        else message.onErased(await eraseChatMessage(message.chatId, message.id));
        onClose();
      } catch (failure) {
        if (failure instanceof ApiFailure && failure.refused) setStep({ at: "failed", code: failure.code });
        else setStep({ at: "unknown" });
      }
    });
    if (outcome === ELSEWHERE_BUSY) setStep({ at: "elsewhere" });
  });

  const sending = step.at === "sending";
  const title = step.at === "unknown" ? say.UNKNOWN_TITLE : say.ERASE_TITLE;
  return (
    <Question title={title} step={sending ? "asking" : step.at} onClose={onClose} locked={sending}>
      {(step.at === "asking" || sending) && <>
        <p>{say.ERASE_WHAT}</p>
        <ul className="q-facts">
          <li><Icon name="copy" size={18} /><span>{say.ERASE_READ}</span></li>
          {aiCopy && <li><Glyph name="clock" /><span>{say.ERASE_AI_COPY}</span></li>}
        </ul>
        {!online && <p role="status">{say.OFFLINE}</p>}
        {sending && <p role="status">Erasing…</p>}
        <Foot>
          <button type="button" data-safe="" className="q-safe-button" onClick={onClose} disabled={sending}>Keep</button>
          <button type="button" className="q-danger" disabled={sending || !online || aiCopy === null} onClick={() => void erase()}>Erase</button>
        </Foot>
      </>}
      {step.at === "looking" && <Status>Looking</Status>}
      {step.at === "failed" && <>
        <p role="alert">{explain(step.code)}</p>
        <Foot>
          <button type="button" data-safe="" className="q-safe-button" onClick={onClose}>Keep</button>
          <button type="button" className="q-quiet" onClick={() => setStep({ at: "asking" })}>Try again</button>
        </Foot>
      </>}
      {step.at === "unknown" && <>
        <p role="alert">{say.UNKNOWN_ERASE}</p>
        <Foot>
          <button type="button" data-safe="" className="q-safe-button" onClick={() => void look()}>Look again</button>
          <button type="button" className="q-quiet" onClick={onClose}>Close</button>
        </Foot>
      </>}
      {step.at === "elsewhere" && <><p role="status">{say.ELSEWHERE}</p><Foot><button type="button" data-safe="" className="q-safe-button" onClick={onClose}>OK</button></Foot></>}
    </Question>
  );
}
