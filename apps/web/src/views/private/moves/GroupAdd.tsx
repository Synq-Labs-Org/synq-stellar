/** Adding to an XLM group from private money: the amount, then whatever stands between it and the group. */
import { useState } from "react";
import { grouped } from "../../../lib/amount.ts";
import { useGroupIn, type Private } from "../../../lib/private/hooks.ts";
import { isOver } from "../../../lib/private/types.ts";
import { Amount, atomsOf } from "../parts/Amount.tsx";
import { Note, Press, Tick, Who } from "../parts/Bits.tsx";
import { Move, Sees } from "../parts/Move.tsx";
import { useOnce } from "../parts/use-once.ts";
import { amountWords } from "../format.ts";
import { go, to } from "../route.ts";
import { Failed } from "./Failed.tsx";
import { privateAddress, useGroupEnd, type GroupFacts } from "./GroupData.tsx";
import { GroupJoining } from "./GroupJoining.tsx";
import { GroupRoute } from "./GroupRoute.tsx";
import "../private-moves.css";

export function GroupAdd({ wallet, groupId, facts }: { wallet: Private; groupId: string; facts: GroupFacts }) {
  const { action, start, dismiss } = useGroupIn(wallet, groupId);
  const [text, setText] = useState("");
  const [who, setWho] = useState(false);
  const [busy, run] = useOnce();
  const { name } = facts;
  const end = useGroupEnd(groupId, name, "out");
  const close = () => void dismiss();
  const mine = facts.mine;
  const already = !!privateAddress(mine, facts.account.address);

  if (action?.step === "FAILED") {
    if (action.error?.code === "GROUP_ADDRESS_FIXED") {
      return (
        <Move end={{ ...end, seen: "none" }} title="Your address here can't change yet" warn step="fixed"
          line="A share under it, or rules that still wait for it, keep it in place. Nothing was moved."
          actions={<>
            {!!facts.me?.shares && <Press onClick={() => { close(); go(`#/g/${groupId}/vault?leave`); }}>Take your share out first</Press>}
            <Press kind={facts.me?.shares ? "plain" : "pri"} onClick={() => { close(); go(`#/g/${groupId}/vault`); }}>Back to the group</Press>
          </>} />
      );
    }
    return <Failed error={action.error} end={{ ...end, seen: "none" }} onFix={close} onClose={close} />;
  }
  if (action?.step === "DONE") {
    return (
      <Move end={end} title="Added" line={`${amountWords(action.amount, 1)} is in ${name}.`} step="done"
        actions={<Press onClick={() => { close(); go(to("group", groupId)); }}>Done</Press>}><Tick /></Move>
    );
  }
  if (action && !isOver(action.step)) return <GroupJoining wallet={wallet} groupId={groupId} facts={facts} />;

  if (facts.mixed) {
    return (
      <Move end={{ ...end, seen: "none" }} title={`Add to ${name}`}
        actions={<Press onClick={() => go(`#/g/${groupId}/funding`)}>Add directly</Press>}>
        <GroupRoute on="direct" hidden={false} onPick={() => go(`#/g/${groupId}/funding`)} />
      </Move>
    );
  }
  if (who) {
    return (
      <Move end={end} title="Who can see" step="who" actions={<Press kind="ghost" onClick={() => setWho(false)}>Back</Press>}>
        <Who rows={[
          ["The group", "That it's you, and your amount."],
          ["Sync", "That it's you."],
          ["Anyone", `${already ? "Your group address" : "A new address"}, its amount and the group's totals. Not that it's you.`],
        ]} />
        <Note>Adding the same amount you just put in can give you away.</Note>
      </Move>
    );
  }
  const held = wallet.snapshot.balances.find((b) => b.asset === 1);
  const available = held?.available ?? null;
  const amount = atomsOf(text);
  const short = amount !== null && available !== null && amount > available;
  const waiting = short && amount <= available + (held?.pending ?? 0n);
  /** A share held under the person's own account keeps them there. */
  const holds = !already && !!facts.me && facts.me.shares > 0n;
  const note = available === null ? "… private" : waiting ? "Some of it is still on its way." : short ? `Not enough. ${grouped(available)} XLM private.` : `${grouped(available)} XLM private`;
  return (
    <Move end={end} title={`Add to ${name}`} step="amount"
      actions={holds ? <Press onClick={() => go(`#/g/${groupId}/vault?leave`)}>Take your share out first</Press> : <>
        <Press disabled={busy || amount === null || short || available === null} onClick={() => run(() => start(amount!))}>Add privately</Press>
        {short && !waiting && <Press kind="ghost" onClick={() => go(to("put-in", String(amount - available!)))}>Put {grouped(amount - available!)} XLM in</Press>}
      </>}
      foot={holds || short ? undefined
        : <Sees onOpen={() => setWho(true)}>{amount === null ? `Anyone sees what ${already ? "your group address" : "a new address"} adds.` : `Anyone sees ${already ? "your group address" : "a new address"} add ${amountWords(amount, 1)}.`}</Sees>}>
      <GroupRoute on="private" direct={!already} onPick={(route) => { if (route === "direct") go(`#/g/${groupId}/funding`); }} />
      {holds ? <Note warn>You hold a share with your account. To add privately, take it out first.</Note>
        : <Amount value={text} onChange={setText} asset={1} note={note} bad={short} />}
      {short && !waiting && !holds && <Note>Putting in first is public.</Note>}
    </Move>
  );
}
