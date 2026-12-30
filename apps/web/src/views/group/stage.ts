/** The one place the group's state is read for its pages. The rules of it are in `lib/group-stage.ts`. */
import { useNow } from "../../lib/hooks.ts";
import { groupStage, type Stage } from "../../lib/group-stage.ts";
import { useGroupPage } from "./context.ts";
import { useGroupReads } from "./reads.tsx";

export function useGroupStage(): Stage {
  const { asset, choice, held, isCreator, members, me } = useGroupPage();
  const { terms, balances, holders } = useGroupReads();
  const now = useNow(15_000);
  const kind = asset.reading ? "reading" : asset.unread ? "unread" : asset.group ? "coins"
    : asset.notStarted && (choice !== null || (held && !isCreator)) ? "gathering" : "old";
  return groupStage({
    kind,
    status: asset.group?.status,
    terms: terms.data,
    totalShares: balances.data?.totalShares ?? null,
    holders: holders.data?.holders.filter((h) => h.sharesAtoms !== "0").map((h) => h.address) ?? null,
    me: members.find((m) => m.userId === me)?.smartAccount ?? "",
    now,
  });
}
