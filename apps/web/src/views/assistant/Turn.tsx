/**
 * One question to Sync and what became of it. Sync is named and marked here only, from a turn the server sent: no
 * message and no member's name can make this shape.
 */
import { useMemo, useState, type ReactNode } from "react";
import type { AssistantTurn } from "@sync-stellar/schemas";
import { CANNOT_ANSWER, isDistress, NO_AI, readAnswer } from "../../lib/assistant.ts";
import { dateTime, shortTime } from "../../lib/network.ts";
import type { Names } from "../../types.ts";
import { Answer } from "./Answer.tsx";
import { Pearl } from "./Pearl.tsx";
import { Understood } from "./Understood.tsx";
import "../../styles/assistant.css";

/** The server says only that a turn waits or runs. A step is shown only when the server names one. */
const PROGRESS = { QUEUED: "Waiting for its turn", RUNNING: "Working on it" } as const;
export const isOpen = (turn: AssistantTurn): boolean => turn.state === "QUEUED" || turn.state === "RUNNING";

export interface TurnProps {
  turn: AssistantTurn;
  groupId: string;
  me: string;
  names: Names;
  /** A code for the step being done, when the server has one, with its words. */
  step?: string | undefined;
  busy?: boolean;
  /** The newest one on the page. */
  newest?: boolean;
  onStop: (turnId: string) => void;
  onWrong: (turnId: string) => void;
  /** Ask the same thing again. Left out where it cannot be done. */
  onAgain?: ((turn: AssistantTurn) => void) | undefined;
  onShowMessage: (messageId: string) => void;
  /** Erases one's own question and its answer. Left out where it cannot be done. */
  onForget?: ((turnId: string) => void) | undefined;
  /** The one place for answers that the app will give without the AI. */
  ready?: ReactNode;
}

export function Turn({ turn, groupId, me, names, step, busy = false, newest = false, onStop, onWrong, onAgain, onShowMessage, onForget, ready }: TurnProps) {
  const mine = turn.asker === me;
  const own = turn.kind !== "GROUP";
  const answer = useMemo(() => (turn.state === "DONE" ? readAnswer(turn.answer) : null), [turn.state, turn.answer]);
  const distress = isDistress(turn);
  const [sure, setSure] = useState(false);
  const flag = turn.state === "DONE" && !!answer && !turn.wrong && !distress;
  const forgettable = mine && !!onForget && !isOpen(turn);
  return (
    <li className={turn.wrong ? "sync-turn is-wrong" : "sync-turn"} data-turn={turn.id}>
      <Pearl working={isOpen(turn)} dim={turn.state !== "DONE" && !isOpen(turn)} />
      <div className="sync-col">
        <p className="sync-who"><span>Sync</span>{own && <> · only you see this</>}</p>
        {answer?.noAi && <p className="sync-note">{NO_AI}</p>}
        {isOpen(turn) ? (
          <div className="sync-progress">
            {/* Read once, when it appears; the changing words are for the eye. */}
            <span className="sr-only">Sync is working on it</span>
            <span aria-hidden="true">{step ?? PROGRESS[turn.state as keyof typeof PROGRESS]}</span>
            {mine && <button type="button" disabled={busy} onClick={() => onStop(turn.id)}>Cancel</button>}
          </div>
        ) : turn.state === "DONE" && answer ? (
          <>
            <Answer answer={answer} groupId={groupId} turnId={turn.id} mine={mine} live={newest} onShowMessage={onShowMessage} />
            {turn.wrong && (
              <p className="sync-warn"><bdi>{turn.wrong.by === me ? "You" : names(turn.wrong.by)}</bdi> {turn.wrong.by === me ? "say" : "says"} this is wrong ·{" "}
                <time dateTime={turn.wrong.at} title={dateTime(turn.wrong.at)}>{shortTime(turn.wrong.at)}</time></p>
            )}
            {!distress && <Understood turnId={turn.id} groupId={groupId} />}
          </>
        ) : (
          <>
            <p className="sync-say">{turn.state !== "DONE" ? turn.sentence ?? CANNOT_ANSWER : turn.answer === null ? "This answer was removed." : CANNOT_ANSWER}</p>
            {ready}
            {mine && onAgain && <button type="button" className="sync-again" onClick={() => onAgain(turn)}>Ask again</button>}
          </>
        )}
        {(flag || forgettable) && (sure && onForget ? (
          <div className="sync-row" role="group" aria-label="Forget this question and answer?">
            <span className="sync-note">Forget this question and answer?</span>
            <button type="button" className="sync-again" disabled={busy} onClick={() => onForget(turn.id)}>Forget</button>
            <button type="button" className="sync-again" onClick={() => setSure(false)}>Keep</button>
          </div>
        ) : (
          <div className="sync-row">
            {flag && <button type="button" className="sync-flag" disabled={busy} onClick={() => onWrong(turn.id)}>That's wrong</button>}
            {forgettable && <button type="button" className="sync-flag" onClick={() => setSure(true)}>Forget</button>}
          </div>
        ))}
      </div>
    </li>
  );
}
