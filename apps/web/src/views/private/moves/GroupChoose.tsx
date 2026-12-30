/** The money cannot simply be taken out. Every choice says what it gives up, and none is chosen for the person. */
import { useId, useState } from "react";
import type { ActionView, LeaveChoice } from "../../../lib/private/types.ts";
import { dateTime } from "../../../lib/network.ts";
import { Note, Press } from "../parts/Bits.tsx";
import { Move, type End } from "../parts/Move.tsx";
import { useOnce } from "../parts/use-once.ts";
import { amountWords, shortAddress } from "../format.ts";
import { go, PRIVATE } from "../route.ts";
import { failure } from "../words.ts";
import "../private-moves.css";

interface Option { key: string; title: string; line: string; press: string; choice: LeaveChoice }

export function GroupChoose({ action, end, choose }: { action: ActionView; end: End; choose: (choice: LeaveChoice) => Promise<unknown> }) {
  const [picked, setPicked] = useState<string | null>(null);
  const [days, setDays] = useState(7);
  const [busy, run] = useOnce();
  const name = useId();
  const { leave, step } = action;
  const waiting = step === "WAITING_IN_QUEUE";
  const options: Option[] = [];
  const known = (atoms: string) => amountWords(atoms, 1);
  if (leave?.queued) {
    if (!waiting) options.push({ key: "keep", title: "Wait for it", line: "Paid when the group has the cash. Nothing is given up.", press: "Wait", choice: { how: "KEEP_QUEUED" } });
    options.push({ key: "cancel", title: "Cancel the request", line: "Your part stays in the group.", press: "Cancel the request", choice: { how: "CANCEL_QUEUED" } });
    for (const pool of leave.unwind) {
      options.push({ key: pool, title: `Fill it from pool ${shortAddress(pool)}`, line: "Takes the cash out of the pool for your request. You pay nothing for it.", press: "Fill the request", choice: { how: "UNWIND", pool } });
    }
  } else if (leave) {
    if (leave.canQueue) options.push({ key: "queue", title: "Wait in the queue", line: "Paid when the group has the cash. Nothing is given up.", press: `Queue for ${days} days`, choice: { how: "QUEUE", days } });
    if (leave.giveUp) {
      const { receive, lose } = leave.giveUp;
      options.push({
        key: "now", title: "Leave now without what's stuck",
        line: `${receive === null ? "What you would get can't be read, so any amount above nothing is accepted." : `You get ${known(receive)}.`} ${lose === null ? "What's stuck is given up for good, and how much can't be read." : `You give up ${known(lose)} for good.`}`,
        press: lose === null ? "Leave now and give up what's stuck" : `Leave now, give up ${amountWords(lose, 1)}`, choice: { how: "NOW_GIVING_UP" },
      });
    }
  }
  const chosen = options.find((o) => o.key === picked);
  const said = action.error ? failure(action.error) : null;
  const title = waiting ? "Waiting in the queue" : leave?.queued ? "A withdrawal is already queued" : "The group can't pay it all now";
  const line = said ? `${said.title}. ${said.line}`
    : leave?.queued ? `${waiting ? "Paid when the group has the cash." : "Those shares stay locked until it is paid or cancelled."} It ends ${dateTime(leave.queued.deadline)}.`
      : waiting ? "Reading the request…" : "Nothing happens until you choose.";
  return (
    <Move end={end} title={title} line={line} warn={!!said || !waiting} step={step}
      actions={<>
        {options.length > 0 && <Press kind={waiting ? "ghost" : "pri"} disabled={busy || !chosen} onClick={() => run(() => choose(chosen!.choice))}>{chosen?.press ?? "Choose one"}</Press>}
        <Press kind={waiting ? "pri" : "plain"} onClick={() => go(PRIVATE)}>{waiting ? "Done" : "Decide later"}</Press>
      </>}>
      {options.length > 0 && (
        <fieldset className="pv-choices">
          <legend className="sr-only">{waiting ? "Change the request" : "How to leave"}</legend>
          {options.map((o) => (
            <label key={o.key}>
              <input type="radio" name={name} checked={picked === o.key} onChange={() => setPicked(o.key)} />
              <span><b>{o.title}</b><small>{o.line}</small></span>
            </label>
          ))}
        </fieldset>
      )}
      {picked === "queue" && (
        <label className="pv-days">Days to wait
          <input type="number" min={1} max={30} value={days} onChange={(e) => setDays(Math.min(30, Math.max(1, Math.round(Number(e.target.value)) || 1)))} />
        </label>
      )}
      {!waiting && !leave?.queued && !leave?.giveUp && !leave?.canQueue && <Note warn>There is nothing to choose yet. Try again later.</Note>}
    </Move>
  );
}
