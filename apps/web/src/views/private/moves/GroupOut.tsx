/** Bringing a private part back to private money. All of it: the group's shares are not split here. */
import { useGroupOut, type Private } from "../../../lib/private/hooks.ts";
import { Figure } from "../parts/Figure.tsx";
import { Note, Press, Steps, Tick } from "../parts/Bits.tsx";
import { Move, Sees } from "../parts/Move.tsx";
import { useOnce } from "../parts/use-once.ts";
import { amountWords } from "../format.ts";
import { go, PRIVATE, to } from "../route.ts";
import { failure } from "../words.ts";
import { Failed } from "./Failed.tsx";
import { useGroupEnd, type GroupFacts } from "./GroupData.tsx";
import { GroupChoose } from "./GroupChoose.tsx";

export function GroupOut({ wallet, groupId, facts }: { wallet: Private; groupId: string; facts: GroupFacts }) {
  const { action, start, choose, dismiss } = useGroupOut(wallet, groupId);
  const [busy, run] = useOnce();
  const end = useGroupEnd(groupId, facts.name, "in");
  const close = () => void dismiss();

  if (!action) {
    const part = facts.me?.xlm ?? null;
    const none = !!facts.me && facts.me.shares === 0n;
    return (
      <Move end={end} title={none ? "Bring it back" : "Take out your part"} step="amount"
        line={none ? "Anything waiting at your group address comes back to your private money." : "It comes back to your private money."}
        actions={<>
          <Press disabled={busy} onClick={() => run(start)}>{none ? "Bring back" : part === null ? "Take out your part" : `Take out ${amountWords(part, 1)}`}</Press>
          <Press kind="plain" onClick={() => go(to("group", groupId))}>Back</Press>
        </>}
        foot={<Sees>Anyone sees that address pay the pool.</Sees>}>
        <Note>The address closes when the money is home. It opens again when you sign for this group.</Note>
        {!none && <div className="pv-big"><Figure atoms={part} asset={1} coin={30} /><small>All of your part, at its worth now</small></div>}
      </Move>
    );
  }
  if (action.step === "FAILED") return <Failed error={action.error} end={{ ...end, seen: "none" }} onFix={close} onClose={close} />;
  if (action.step === "DONE") {
    return (
      <Move end={end} title="Back in private" line={`${amountWords(action.amount, 1)} returned.`} step="done"
        actions={<Press onClick={() => { close(); go(PRIVATE); }}>Done</Press>}><Tick /></Move>
    );
  }
  if (action.step === "NEEDS_LEAVE_DECISION" || action.step === "WAITING_IN_QUEUE") {
    return <GroupChoose key={action.step} action={action} end={{ ...end, seen: "none" }} choose={choose} />;
  }
  const trouble = action.error ? failure(action.error) : null;
  const at = ["PREPARING", "OPENING_ADDRESS", "LEAVING"].includes(action.step) ? 0 : 1;
  return (
    <Move end={end} title="Taking out" step="going" busy warn={!!trouble}
      line={trouble ? `${trouble.title}. Still checking.` : "You can close this. It carries on."}
      actions={<Press onClick={() => go(PRIVATE)}>Done</Press>}>
      <Steps names={["Out of the group", "Back in private"]} at={at} />
    </Move>
  );
}
