/** A question to pay from the vault: what it is for, how much is covered, what each person said, and the reader's answer. */
import type { Goal } from "@sync-stellar/schemas";
import { actions, answers, closed, heldUntilMs, leftAtoms, myAtoms, PAYEE_CLOSED, phaseOf } from "../../lib/goals.ts";
import { explorerTx } from "../../lib/network.ts";
import type { Coin } from "../../lib/asset-groups.ts";
import type { Names } from "../../types.ts";
import { CoinMark } from "../../ui/Coin.tsx";
import { Avatar } from "../../ui/icons.tsx";
import { amountOf, dayOf, firstName, nameOf, payeeName } from "./parts.tsx";

export interface Answering { yes: () => void; take: () => void; decline: () => void; again: () => void }

const figure = (atoms: bigint | string, asset: string) => amountOf(atoms, asset).replace(` ${asset}`, "");

export function Question({ goal, names, me, now, act, outside = false }: { goal: Goal; names: Names; me: string; now: number; act: Answering; outside?: boolean }) {
  const phase = phaseOf(goal, now);
  const can = actions(goal, me, now, outside);
  const mine = myAtoms(goal);
  const payee = payeeName(goal, names);
  const target = BigInt(goal.terms.target);
  const raised = BigInt(goal.raisedAtoms);
  const part = (n: bigint) => `${Number((n * 1000n) / target) / 10}%`;
  const back = BigInt(goal.returned.find((r) => r.address === goal.myAddress)?.atoms ?? "0");
  const stuck = !!goal.myAddress && goal.blocked.members.includes(goal.myAddress);
  const unpaid = phase === "full" && goal.blocked.payee;
  const paid = phase === "paid" && goal.payment ? explorerTx(goal.payment.txHash) : null;
  const heading = phase === "open" ? `${figure(raised, goal.asset)} of ${figure(target, goal.asset)} covered`
    : phase === "full" ? (unpaid ? "Not paid" : "All covered") : phase === "paid" ? "Paid" : phase === "cancelled" ? "Cancelled" : "Not covered";
  const aside = phase === "open" ? (mine > 0n ? `${figure(leftAtoms(goal), goal.asset)} to go` : `Until ${dayOf(goal.terms.deadline)}`)
    : phase === "missed" ? `${dayOf(goal.terms.deadline)} passed` : phase === "paid" && goal.payment ? dayOf(Date.parse(goal.payment.at) / 1000) : "";
  return (
    <div className="goal-question">
      <div className="goal-question-head">
        <span><bdi>{goal.title}</bdi><small>to {payee}</small></span>
        <b>{figure(target, goal.asset)} <CoinMark coin={goal.asset as Coin} size={16} /><span className="sr-only">{goal.asset}</span></b>
      </div>
      {!closed(phase) && phase !== "paid" && (
        <div className="goal-bar" role="img" aria-label={`${figure(raised, goal.asset)} of ${figure(target, goal.asset)} covered`}>
          <i style={{ width: part(raised - mine) }} /><i className="mine" style={{ width: part(mine) }} />
        </div>
      )}
      <p className="goal-question-line"><strong>{heading}</strong><span>{aside}</span></p>
      <ul className="goal-answers" aria-label="Answers">
        {answers(goal, now).map((row) => {
          const name = nameOf(names, row.personId, row.address);
          return (
            <li key={row.address} data-answer={row.answer}>
              <Avatar name={name} seed={row.personId ?? row.address} size={28} />
              <span>{row.me ? "You" : firstName(name)}</span>
              <small>{row.answer}</small>
              <b>{figure(row.atoms, goal.asset)}</b>
            </li>
          );
        })}
      </ul>
      {phase === "open" && goal.payeeClosed && <p className="goal-box warn" role="status">{PAYEE_CLOSED}</p>}
      {phase === "open" && mine === 0n && goal.myAddress && !outside && !goal.payeeClosed && (
        <>
          <p className="goal-hint">Only people who say yes pay.</p>
          <div className="goal-pair">
            {can.give && <button type="button" className="goal-go" onClick={act.yes}>Say yes</button>}
            {can.decline && <button type="button" className="goal-other" onClick={act.decline}>Not me</button>}
          </div>
        </>
      )}
      {phase === "open" && mine > 0n && (
        <>
          <p className="goal-hint">Your {figure(mine, goal.asset)} is in. Take it back until all {figure(target, goal.asset)} is covered.</p>
          <div className="goal-pair"><button type="button" className="goal-other" onClick={act.take}>Take back my yes</button></div>
        </>
      )}
      {phase === "full" && !unpaid && <p className="goal-box" role="status">Paying {payee}.</p>}
      {unpaid && (
        <>
          <p className="goal-box warn" role="status">{payee} couldn't receive it. Unpaid by {dayOf(heldUntilMs(goal) / 1000)}? Take yours back.</p>
          <button type="button" className="goal-go" onClick={act.again}>Try again</button>
        </>
      )}
      {phase === "full" && can.takeBack && <button type="button" className="goal-other" onClick={act.take}>Take back my yes</button>}
      {paid && <a className="goal-quiet" href={paid} target="_blank" rel="noreferrer noopener">See the payment</a>}
      {closed(phase) && mine > 0n && (
        <>
          <p className={stuck ? "goal-box warn" : "goal-box"} role="status">
            {stuck ? `Your wallet couldn't receive it. Your ${figure(mine, goal.asset)} is safe.` : `Sending your ${figure(mine, goal.asset)} to your wallet.`}
          </p>
          <button type="button" className="goal-quiet" onClick={act.take}>Take yours back now</button>
        </>
      )}
      {closed(phase) && mine === 0n && back > 0n && <p className="goal-box good" role="status">Your {figure(back, goal.asset)} is in your wallet.</p>}
    </div>
  );
}
