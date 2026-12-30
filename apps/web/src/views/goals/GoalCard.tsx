/** A goal where it was started in the chat: how far it is, and the way to it. */
import type { ReactNode } from "react";
import { txStatePayloadSchema, type ChatEvent, type Goal } from "@sync-stellar/schemas";
import { goalApi } from "../../lib/goals-api.ts";
import { closed, phaseOf, progress } from "../../lib/goals.ts";
import { useNow, useResource } from "../../lib/hooks.ts";
import type { Names } from "../../types.ts";
import { Orb, orbLook } from "../../ui/Orb.tsx";
import { statusOf } from "./GoalsSection.tsx";
import { Question } from "./Question.tsx";
import { amountOf, Ring } from "./parts.tsx";

export function GoalCardView({ goal, names, me, now, onChanged = () => {} }: { goal: Goal; names: Names; me: string; now: number; onChanged?: () => void }) {
  const phase = phaseOf(goal, now);
  const who = goal.creatorId === me ? "You" : names(goal.creatorId);
  const to = (sheet: string) => () => { location.hash = `#/goal/${goal.id}${sheet}`; };
  if (goal.fromVault) {
    return (
      <div className="goal-card-wrap">
        <a className="goal-asks" href={`#/goal/${goal.id}`}>{who} {goal.creatorId === me ? "ask" : "asks"} to pay from the vault</a>
        <Question goal={goal} names={names} me={me} now={now} act={{
          yes: to("?yes"), take: to("?take"), again: onChanged,
          // Saying "not me" moves no money, so it is said from here.
          decline: () => void goalApi("declineGoal", { id: goal.id, body: {} }).then(onChanged, to("")),
        }} />
      </div>
    );
  }
  return (
    <div className="goal-card-wrap">
      <small>{who} started a goal</small>
      <div className="goal-card">
        <a href={`#/goal/${goal.id}`}>
          <span className="goal-mini">
            <Orb look={orbLook(goal.id)} size={64} />
            <Ring part={closed(phase) ? 0 : progress(goal)} size={84} tone={phase === "open" ? "open" : closed(phase) ? "off" : "good"} />
            <b>{amountOf(goal.raisedAtoms, "").trim()}</b>
          </span>
          <span className="goal-row-text">
            <bdi>{goal.title}</bdi>
            <small>of {amountOf(goal.terms.target, goal.asset)}</small>
            <small data-tone={phase === "full" || phase === "paid" ? "good" : undefined}>{statusOf(goal, names, now)}</small>
          </span>
        </a>
        {phase === "open" && goal.myAddress && !goal.payeeClosed && <button type="button" className="goal-card-act" onClick={to("?yes")}>Give</button>}
      </div>
    </div>
  );
}

/** The card for the event that says a goal was created. Null until the goal it made is known. */
export function GoalCard({ groupId, event, names, me, fallback }: { groupId: string; event: ChatEvent; names: Names; me: string; fallback: ReactNode }) {
  const now = useNow(15_000);
  const payload = txStatePayloadSchema.safeParse(event.payload).data;
  const hash = payload?.txHash ?? payload?.transaction ?? null;
  const read = useResource(`goal-cards:${groupId}:${hash}`, (signal) => goalApi("goals", { id: groupId, signal }), 60_000);
  const goal = read.data?.goals.find((g) => !!hash && g.createdTx === hash);
  return goal ? <li className="goal-card-line"><GoalCardView goal={goal} names={names} me={me} now={now} onChanged={read.reload} /></li> : <>{fallback}</>;
}
