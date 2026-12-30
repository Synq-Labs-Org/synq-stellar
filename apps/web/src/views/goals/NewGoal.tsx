/**
 * A new goal, or a question to pay something from the vault: the same contract, so the same sheet in two wordings. What
 * is signed is compared with what was typed; who gets paid is shown before the passkey when only the server knew their
 * address.
 */
import { useState } from "react";
import { goalApi } from "../../lib/goals-api.ts";
import { MAX_MEMBERS } from "@sync-stellar/goals/terms";
import { parseDecimal } from "../../lib/amount.ts";
import { shortAddress } from "../../lib/payments.ts";
import type { Coin } from "../../lib/asset-groups.ts";

/** A goal is never in euros. */
type GoalCoin = Exclude<Coin, "EURC">;
import type { PeopleLive } from "../../lib/usePeople.ts";
import type { Member, Names } from "../../types.ts";
import { Field } from "../../ui/components.tsx";
import { Avatar } from "../../ui/icons.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import { Choice } from "../group/money-tab/pieces.tsx";
import { useGoalFlow } from "./flow.ts";
import { Amount, dayOf, Lines } from "./parts.tsx";
import { Sign } from "./sheets.tsx";

const YEAR_MS = 365 * 86_400_000;
const pad = (n: number) => String(n).padStart(2, "0");
const dateValue = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
/** The end of the chosen day where the reader is, in ledger seconds. Null when it is no day at all. */
export function endOfDay(date: string): number | null {
  const ms = new Date(`${date}T23:59:59`).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

export function NewGoal({ groupId, members, me, names, people, coins, fromVault, onClose, onCreated, creating = false, onRecheck, now = Date.now() }: {
  groupId: string; members: readonly Member[]; me: string; names: Names; people: PeopleLive | undefined;
  coins: readonly GoalCoin[]; fromVault: boolean; onClose: () => void; onCreated: (goalId: string) => void; now?: number;
  /** An earlier new goal was sent and has no answer yet. */
  creating?: boolean; onRecheck?: () => void;
}) {
  const flow = useGoalFlow(`${groupId}:create`, onCreated, creating, onRecheck);
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [coin, setCoin] = useState<GoalCoin>(coins[0] ?? "USDC");
  const [date, setDate] = useState("");
  const [payee, setPayee] = useState("");
  const [address, setAddress] = useState("");

  const inIt = members.filter((m) => m.smartAccount).slice(0, MAX_MEMBERS);
  const others = (people?.data?.contacts ?? []).filter((c) => !members.some((m) => m.userId === c.userId));
  const target = parseDecimal(text, 7);
  const deadline = date ? endOfDay(date) : null;
  const pasted = address.trim();
  const chosen = payee === "address" ? (/^[CG][A-Z2-7]{55}$/.test(pasted) ? pasted : null) : payee || null;
  const ready = !!title.trim() && target !== null && target >= 10_000n && deadline !== null && deadline * 1000 > now && chosen !== null && inIt.length > 0;
  const locked = flow.state.at !== "idle" && flow.state.at !== "failed";
  const member = members.find((m) => m.userId === payee);
  const review = flow.state.at === "review" ? flow.state.operation : null;

  const press = () => {
    if (!ready) return;
    // Somebody of the group or a pasted address is known here, and the signed address must be that one.
    const known = payee === "address" ? pasted : member?.smartAccount ?? null;
    const body = {
      title: title.trim(), note: "", asset: coin, targetAtoms: String(target), deadline: deadline!,
      payee: payee === "address" ? { type: "ADDRESS" as const, address: pasted } : { type: "PERSON" as const, personId: payee },
      ...(fromVault ? { fromVault } : {}),
    };
    void flow.start({
      review: known === null,
      prepare: async (key) => ({
        operation: await goalApi("createGoal", { id: groupId, key, body }),
        asked: { kind: "create", title: body.title, note: "", asset: coin, target: target!, deadline: deadline!, payee: known, mostMembers: inIt.length },
      }),
    });
  };

  return (
    <Sheet title={fromVault ? "Pay from the vault" : "New goal"} onClose={onClose} stay={flow.state.at === "busy"}>
      <Field label={fromVault ? "What for" : "Name"}>{(id) => (
        <input id={id} value={title} maxLength={80} disabled={locked} onChange={(e) => setTitle(e.target.value)} />
      )}</Field>
      <p className="goal-label">How much</p>
      <Amount value={text} onChange={setText} most={null} asset={coin} look={groupId} disabled={locked} label="How much" />
      {coins.length > 1 && <Choice label="Coin" value={coin} onChange={(v) => !locked && setCoin(v)} options={coins.map((c) => [c, c] as const)} />}
      <Field label={fromVault ? "Answer by" : "By when"}>{(id) => (
        <input id={id} type="date" value={date} min={dateValue(now + 86_400_000)} max={dateValue(now + YEAR_MS - 86_400_000)} disabled={locked} onChange={(e) => setDate(e.target.value)} />
      )}</Field>
      <Field label={fromVault ? "Pay to" : "Who gets paid"}>{(id) => (
        <select id={id} value={payee} disabled={locked} onChange={(e) => setPayee(e.target.value)}>
          <option value="">Choose</option>
          {members.filter((m) => m.smartAccount).map((m) => <option key={m.userId} value={m.userId}>{m.userId === me ? "You" : names(m.userId)}</option>)}
          {others.map((c) => <option key={c.userId} value={c.userId}>{c.displayName}</option>)}
          <option value="address">Another address…</option>
        </select>
      )}</Field>
      {payee === "address" && (
        <Field label="Stellar address">{(id) => (
          <input id={id} value={address} autoComplete="off" spellCheck={false} disabled={locked} onChange={(e) => setAddress(e.target.value)} />
      )}</Field>
      )}
      {member?.smartAccount && <p className="goal-hint"><code title={member.smartAccount}>{shortAddress(member.smartAccount)}</code></p>}
      <div className="goal-who">
        <p className="goal-label">Who can give</p>
        <p>{inIt.map((m) => <Avatar key={m.userId} name={names(m.userId)} seed={m.userId} size={30} />)}<span>{inIt.length === members.length ? `All ${inIt.length}` : `${inIt.length} of ${members.length}`}</span></p>
        {inIt.length < members.length && <p className="goal-hint">People without an account yet are left out.</p>}
      </div>
      <p className="goal-hint">{fromVault ? "Only people who say yes pay, from their own share." : "These can't be changed later."}</p>
      {review && (
        <>
          <Lines lines={[
            ["Pays", <span key="p">{names(payee)} <code title={review.terms.payee}>{shortAddress(review.terms.payee)}</code></span>],
            ["Amount", `${text} ${coin}`], ["By", dayOf(review.terms.deadline)],
          ]} />
          {review.warnings.length > 0 && <p className="goal-warning" role="status">This address cannot receive {coin} yet. It will not be paid until it can.</p>}
        </>
      )}
      <Sign flow={flow} disabled={!review && !ready} onClose={onClose} onPress={review ? () => void flow.confirm() : press}
        label={review ? "Confirm with passkey" : fromVault ? "Ask the group with passkey" : "Start with passkey"}
        waiting={fromVault ? "Sending the question. No money moves." : "Starting the vault. No money moves."}
        failed={fromVault ? "It was not sent. Nobody was asked." : "It didn't start. Nothing moved."}
        unsure={fromVault ? "Do not ask again until it is checked." : "Do not start it again until it is checked."} />
    </Sheet>
  );
}
