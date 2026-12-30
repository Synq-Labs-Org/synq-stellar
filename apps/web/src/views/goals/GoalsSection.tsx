/** The group's goals on its Money page: the way to start one, and each that is there. */
import { useState } from "react";
import type { Goal } from "@sync-stellar/schemas";
import { ApiFailure } from "../../lib/api.ts";
import { coinsOf, type Mode } from "../../lib/asset-groups.ts";
import { goalApi } from "../../lib/goals-api.ts";
import { closed, phaseOf, progress, timeLeft } from "../../lib/goals.ts";
import { useNow, useResource } from "../../lib/hooks.ts";
import { useGroupMode } from "../../lib/group-look.ts";
import type { PeopleLive } from "../../lib/usePeople.ts";
import type { Member, Names } from "../../types.ts";
import { Failure } from "../../ui/components.tsx";
import { Orb, orbLook } from "../../ui/Orb.tsx";
import { NewGoal } from "./NewGoal.tsx";
import { amountOf, payeeName, Ring } from "./parts.tsx";

export function statusOf(goal: Goal, names: Names, now: number): string {
  const phase = phaseOf(goal, now);
  if (phase === "paid") return `Paid to ${payeeName(goal, names)}`;
  if (phase === "full") return goal.blocked.payee ? "Reached. Not paid yet" : `Reached. Paying ${payeeName(goal, names)}`;
  if (phase === "open") return goal.payeeClosed ? "Can't take more. Who it pays has closed their account" : timeLeft(goal.terms.deadline, now);
  const word = phase === "cancelled" ? "Cancelled" : "Missed";
  const returned = goal.returned.reduce((sum, r) => sum + BigInt(r.atoms), 0n);
  if (goal.raisedAtoms !== "0") return `${word}. Sending money back`;
  return returned > 0n ? `${word}. ${amountOf(returned, goal.asset)} sent back` : word;
}

export function GoalRow({ goal, names, now }: { goal: Goal; names: Names; now: number }) {
  const phase = phaseOf(goal, now);
  return (
    <a className="goal-row" href={`#/goal/${goal.id}`}>
      <span className="goal-mini">
        <Orb look={orbLook(goal.id)} size={40} />
        <Ring part={closed(phase) ? 0 : progress(goal)} size={50} tone={phase === "open" ? "open" : closed(phase) ? "off" : "good"} />
      </span>
      <span className="goal-row-text"><bdi>{goal.title}</bdi><small>{statusOf(goal, names, now)}</small></span>
      <b>{amountOf(goal.raisedAtoms, "").trim()}<small> of {amountOf(goal.terms.target, goal.asset)}</small></b>
    </a>
  );
}

export function GoalsSection({ groupId, members, me, names, people, vaultMode }: {
  groupId: string; members: readonly Member[]; me: string; names: Names; people: PeopleLive | undefined;
  /** What the group's vault holds, when it has one a share can come from. */
  vaultMode: Mode | null;
}) {
  const now = useNow(15_000);
  const read = useResource(`goals:${groupId}`, (signal) => goalApi("goals", { id: groupId, signal }), 15_000);
  const [making, setMaking] = useState<"goal" | "vault" | null>(null);
  // A goal is in USDC or XLM: a euro group starts none, and is offered no dollars.
  const euro = useGroupMode(groupId) === "EURC_ONLY" || vaultMode === "EURC_ONLY";
  // Where the server has no goals, nothing of them is shown.
  if (read.error instanceof ApiFailure && read.error.code === "CAPABILITY_UNAVAILABLE") return null;
  const goals = read.data?.goals ?? [];
  const who = (id: string) => (id === me ? "You" : names(id));
  return (
    <section className="goal-section">
      <h2 className="sr-only">Goals</h2>
      {!euro && <div className="goal-starts">
        <button type="button" onClick={() => setMaking("goal")}>New goal</button>
        {vaultMode && <button type="button" onClick={() => setMaking("vault")}>Ask to pay from the vault</button>}
      </div>}
      <Failure error={read.error} what="Goals" />
      {goals.map((goal) => <GoalRow key={goal.id} goal={goal} names={who} now={now} />)}
      {making && (
        <NewGoal groupId={groupId} members={members} me={me} names={names} people={people} fromVault={making === "vault"}
          coins={making === "vault" ? coinsOf(vaultMode!) as readonly ("USDC" | "XLM")[] : ["USDC", "XLM"]} creating={!!read.data?.creating} onRecheck={read.reload} onClose={() => setMaking(null)}
          onCreated={(id) => { read.reload(); location.hash = `#/goal/${id}`; }} />
      )}
    </section>
  );
}
