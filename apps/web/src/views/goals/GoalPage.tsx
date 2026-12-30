/** One goal: how much is in, who is in it, what happens to it, and what the reader may do now. */
import { useState } from "react";
import type { AssetGroupDto, Goal } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../../lib/api.ts";
import { assetApi } from "../../lib/asset-groups-api.ts";
import { goalApi } from "../../lib/goals-api.ts";
import { actions, closed, heldUntilMs, myAtoms, PAYEE_CLOSED, phaseOf, timeLeft, type Phase } from "../../lib/goals.ts";
import { useNow, useResource } from "../../lib/hooks.ts";
import { dateTime, explorerTx } from "../../lib/network.ts";
import { shortAddress } from "../../lib/payments.ts";
import type { Member, Names } from "../../types.ts";
import { Failure, Notice } from "../../ui/components.tsx";
import { RoundAction, RoundActions } from "../../ui/RoundActions.tsx";
import { failureWords } from "./flow.ts";
import { amountOf, dayOf, GoalOrbit, momentOf, payeeName, type Tone } from "./parts.tsx";
import { Question, type Answering } from "./Question.tsx";
import { CancelSheet, GiveSheet, TakeBackSheet } from "./sheets.tsx";

export type GoalSheetName = "give" | "take" | "cancel" | null;


export function headline(goal: Goal, phase: Phase, names: Names): { title: string; line: string; tone: Tone } {
  const payee = payeeName(goal, names);
  const total = amountOf(goal.terms.target, goal.asset);
  if (phase === "paid") return { title: `Paid to ${payee}`, line: `${total}${goal.payment ? `, ${momentOf(goal.payment.at)}` : ""}`, tone: "good" };
  if (phase === "full") {
    return goal.blocked.payee
      ? { title: `${payee} couldn't be paid`, line: "The money is still in the vault", tone: "warn" }
      : { title: goal.fromVault ? "All covered" : "Reached", line: `Paying ${payee}.`, tone: "good" };
  }
  if (phase === "open") return { title: goal.title, line: goal.payeeClosed ? PAYEE_CLOSED : `Pays ${payee} when full`, tone: "open" };
  const stillIn = goal.givers.length;
  const title = phase === "cancelled" ? "Cancelled" : goal.fromVault ? `${dayOf(goal.terms.deadline)} passed` : "Missed";
  const sent = goal.returned.reduce((sum, r) => sum + BigInt(r.atoms), 0n);
  const count = goal.returned.length;
  if (stillIn === 0 && sent > 0n) return { title: `${title}. All sent back`, line: `${amountOf(sent, goal.asset)} returned to ${count === 1 ? "1 person" : `${count} people`}`, tone: "off" };
  if (stillIn > 0) return { title, line: goal.blocked.members.length === stillIn ? "Some money is still in the vault." : "Sending everyone's money back.", tone: "off" };
  return { title: `${title}. All sent back`, line: phase === "missed" ? `Not full by ${dayOf(goal.terms.deadline)}` : "Nothing is left in it.", tone: "off" };
}

/** The sentence under the figures about the reader's own money. Null when there is nothing to say. */
export function mine(goal: Goal, phase: Phase): string | null {
  const atoms = myAtoms(goal);
  const back = BigInt(goal.returned.find((r) => r.address === goal.myAddress)?.atoms ?? "0");
  const where = goal.fromVault ? "your wallet" : "your account";
  if (closed(phase)) {
    if (atoms > 0n) {
      return goal.myAddress && goal.blocked.members.includes(goal.myAddress)
        ? `Yours didn't arrive. ${where === "your wallet" ? "Your wallet" : "Your account"} couldn't receive it. Your ${amountOf(atoms, goal.asset)} is safe in the vault, and nobody else can take it.`
        : `Your ${amountOf(atoms, goal.asset)} is on its way to ${where}.`;
    }
    return back > 0n ? `Your ${amountOf(back, goal.asset)} is in ${where}.` : null;
  }
  if (phase === "open" && atoms > 0n && goal.fromVault) return `Your ${amountOf(atoms, goal.asset)} is in. Take it back until all ${amountOf(goal.terms.target, goal.asset)} is covered.`;
  return null;
}

export function GoalView({ goal, names, me, asset, now, onChanged, open = null, outside = false }: {
  goal: Goal; names: Names; me: string; asset: AssetGroupDto | null; now: number; onChanged: () => void; open?: GoalSheetName;
  /** The reader has left the group: the page is their way to their own money, and to nothing else. */
  outside?: boolean;
}) {
  // A card in the chat can send somebody here to answer: the address then says which sheet.
  const [sheet, setSheet] = useState<GoalSheetName>(open ?? (location.hash.endsWith("?yes") ? "give" : location.hash.endsWith("?take") ? "take" : null));
  const [declining, setDeclining] = useState<{ busy: boolean; error: unknown }>({ busy: false, error: null });
  const phase = phaseOf(goal, now);
  const can = actions(goal, me, now, outside);
  const { title, line, tone } = headline(goal, phase, names);
  const own = mine(goal, phase);
  const close = () => { setSheet(null); onChanged(); };
  const decline = async () => {
    setDeclining({ busy: true, error: null });
    try {
      await goalApi("declineGoal", { id: goal.id, body: {} });
      setDeclining({ busy: false, error: null });
      onChanged();
    } catch (error) {
      setDeclining({ busy: false, error });
    }
  };
  const inFull = phase === "full" && goal.blocked.payee;
  const paymentLink = goal.payment ? explorerTx(goal.payment.txHash) : null;
  const inHand = closed(phase) && myAtoms(goal) === 0n && goal.returned.some((r) => r.address === goal.myAddress);
  const act: Answering = { yes: () => setSheet("give"), take: () => setSheet("take"), decline: () => void decline(), again: onChanged };
  const sheets = (
    <>
      {sheet === "give" && !outside && !goal.payeeClosed && <GiveSheet goal={goal} names={names} asset={asset} onClose={close} onChanged={onChanged} />}
      {sheet === "take" && <TakeBackSheet goal={goal} names={names} onClose={close} onChanged={onChanged} />}
      {sheet === "cancel" && <CancelSheet goal={goal} onClose={close} onChanged={onChanged} />}
    </>
  );
  const terms = (
    <dl className="goal-lines goal-terms">
      <div><dt>Pays</dt><dd>{goal.payeeId && <>{payeeName(goal, names)} </>}<code title={goal.terms.payee}>{shortAddress(goal.terms.payee)}</code></dd></div>
      <div><dt>By</dt><dd>{dateTime(new Date(Number(goal.terms.deadline) * 1000).toISOString())}</dd></div>
      <div><dt>If it isn't full by then</dt><dd>Everyone gets their own back</dd></div>
    </dl>
  );
  const back = <a className="goal-back" href={outside ? "#/" : `#/g/${goal.groupId}/vault`}>{outside ? "Back to your groups" : "Back to the group"}</a>;
  const cancelLink = can.cancel && <button type="button" className="goal-cancel" onClick={() => setSheet("cancel")}>Cancel the vault</button>;
  if (goal.fromVault) {
    return (
      <div className="goal-page">
        {back}
        <h1 className="sr-only">{goal.title}</h1>
        {!goal.current && <Notice tone="warn">The network cannot be read just now. This is what was last seen.</Notice>}
        <Question goal={goal} names={names} me={me} now={now} act={act} outside={outside} />
        {declining.error !== null && <Notice tone="error">{failureWords(declining.error)}</Notice>}
        {cancelLink}
        {terms}
        {sheets}
      </div>
    );
  }

  return (
    <div className="goal-page">
      {back}
      <h1 className="goal-name">{goal.title}</h1>
      {!goal.current && <Notice tone="warn">The network cannot be read just now. This is what was last seen.</Notice>}
      <GoalOrbit goal={goal} names={names} now={now} tone={tone} label={(p) => (
        p.text === "back" ? `${amountOf(p.atoms, "").trim()} back` : p.text === "waiting" ? "Sending" : p.text === "held" ? "Held" : amountOf(p.atoms, "").trim()
      )}>
        <strong>{amountOf(phase === "paid" ? goal.terms.target : goal.raisedAtoms, "").trim()}</strong>
        <span>of {amountOf(goal.terms.target, goal.asset)}</span>
      </GoalOrbit>
      <div className="goal-said" role="status">
        {phase !== "open" && <h2>{title}</h2>}
        {phase === "open" && <p className="goal-time">{timeLeft(goal.terms.deadline, now)}</p>}
        <p>{line}</p>
        {phase === "paid" && <p className="goal-hint">Confirmed on the network.</p>}
        {phase === "full" && !inFull && heldUntilMs(goal) < now && <p className="goal-hint">It has waited seven days. Anyone who put money in can take it back.</p>}
      </div>
      {inFull && <p className="goal-box warn" role="status">Unpaid by {dayOf(heldUntilMs(goal) / 1000)}? Everyone can take theirs back.</p>}
      {own && <p className={inHand ? "goal-box good" : "goal-hint"}>{own}</p>}
      {paymentLink && <a className="goal-quiet" href={paymentLink} target="_blank" rel="noreferrer noopener">See the payment</a>}
      {inFull && <button type="button" className="goal-go" onClick={onChanged}>Try again</button>}
      {(can.give || can.takeBack) && (
        <RoundActions>
          {can.give && <RoundAction icon="plus" first label="Give" onClick={act.yes} />}
          {can.takeBack && <RoundAction icon="up" label={closed(phase) ? "Take yours back now" : "Take back"} onClick={act.take} />}
        </RoundActions>
      )}
      {closed(phase) && goal.givers.length > 0 && <button type="button" className="goal-quiet" onClick={onChanged}>Check again</button>}
      {cancelLink}
      {terms}
      {sheets}
    </div>
  );
}

/** Still moving: read often. Settled: once in a while. */
const settled = (goal: Goal | null, now: number) =>
  !!goal && goal.pending.length === 0 && (goal.state === "PAID" || (closed(phaseOf(goal, now)) && goal.givers.length === 0));

export function GoalPage({ goalId, me }: { goalId: string; me: string }) {
  const now = useNow(5000);
  const [last, setLast] = useState<Goal | null>(null);
  const read = useResource(`goal:${goalId}`, async (signal) => {
    const goal = await goalApi("goal", { id: goalId, signal });
    setLast(goal);
    return goal;
  }, settled(last?.id === goalId ? last : null, now) ? 60_000 : 6000);
  // Kept while it is read again, so that a sheet on top of it is not taken away.
  const goal = read.data ?? (last?.id === goalId ? last : null);
  const group = useResource(`goal-group:${goal?.groupId ?? ""}`, async (signal) => (goal ? api("getGroup", { params: { id: goal.groupId }, signal }) : null));
  const vault = useResource(`goal-vault-of:${goal?.groupId ?? ""}`, async (signal) =>
    (goal ? assetApi("assetGroup", { params: { id: goal.groupId }, signal }).catch(() => null) : null));
  const members: readonly Member[] = group.data?.members ?? [];
  const outside = group.error instanceof ApiFailure && group.error.code === "GROUP_NOT_FOUND";
  // From outside the group nobody's name can be read, which does not make them former members.
  const names: Names = (id) => (id === me ? "You" : members.find((m) => m.userId === id)?.displayName ?? (outside ? "Member" : "Former or unknown member"));
  if (!goal) {
    return (
      <div className="goal-page">
        <Failure error={read.error} what="Goal" />
        {!read.error && <p className="goal-hint" role="status">Reading the goal…</p>}
      </div>
    );
  }
  return <GoalView goal={goal} names={names} me={me} asset={vault.data?.mode ? vault.data : null} now={now} onChanged={read.reload} outside={outside} />;
}

