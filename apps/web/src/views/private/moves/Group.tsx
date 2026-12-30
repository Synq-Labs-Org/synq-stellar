/** One group, from private money. The address says adding or taking out; on its own it shows what is going on. */
import type { Private } from "../../../lib/private/hooks.ts";
import { Press } from "../parts/Bits.tsx";
import { Move } from "../parts/Move.tsx";
import { go, PRIVATE } from "../route.ts";
import { GroupAdd } from "./GroupAdd.tsx";
import { privateAddress, useGroupEnd, useGroupFacts } from "./GroupData.tsx";
import { GroupOut } from "./GroupOut.tsx";
import { GroupPart } from "./GroupPart.tsx";

export function Group({ wallet, groupId, part }: { wallet: Private; groupId: string; part: "home" | "add" | "out" }) {
  const facts = useGroupFacts(groupId);
  const end = useGroupEnd(groupId, facts.name, "out");
  const { actions } = wallet.snapshot;
  const adding = actions[`groupIn:${groupId}`];
  const leaving = actions[`groupOut:${groupId}`];
  const props = { wallet, groupId, facts };

  if (part === "out" || (part === "home" && leaving)) return <GroupOut {...props} />;
  if (part === "add" || adding) return <GroupAdd {...props} />;
  const hidden = !!privateAddress(facts.mine, facts.account.address);
  if (hidden && facts.me && facts.me.shares > 0n) return <GroupPart groupId={groupId} facts={facts} />;
  const unread = !facts.detail.data || !facts.balances.data;
  if (unread) {
    const failed = facts.detail.error || facts.balances.error;
    return (
      <Move end={{ ...end, seen: "none" }} title={facts.name} step="reading" warn={!!failed}
        line={failed ? "The group can't be read just now." : "Reading the group…"}
        actions={<>
          {!!failed && <Press onClick={() => { facts.detail.reload(); facts.balances.reload(); }}>Try again</Press>}
          <Press kind="plain" onClick={() => go(PRIVATE)}>Close</Press>
        </>} />
    );
  }
  return <GroupAdd {...props} />;
}
