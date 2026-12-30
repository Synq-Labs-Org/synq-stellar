/** The reader's part in a group, held under their private address, and who sees what of it. */
import { Figure } from "../parts/Figure.tsx";
import { Press, Who } from "../parts/Bits.tsx";
import { Move } from "../parts/Move.tsx";
import { shortAddress } from "../format.ts";
import { go, to } from "../route.ts";
import { useGroupEnd, type GroupFacts } from "./GroupData.tsx";
import "../private-moves.css";

export function GroupPart({ groupId, facts }: { groupId: string; facts: GroupFacts }) {
  const end = useGroupEnd(groupId, facts.name, "in");
  const own = facts.members.find((m) => m.smartAccount === facts.mine)?.displayName ?? "You";
  return (
    <Move end={end} title="Your part" line="Private. Only you hold it." step="part"
      actions={<>
        <Press onClick={() => go(to("group", groupId, "out"))}>Take out</Press>
        <Press kind="plain" onClick={() => go(to("group", groupId, "add"))}>Add more</Press>
      </>}>
      <div className="pv-big">
        <Figure atoms={facts.me?.xlm ?? null} asset={1} coin={30} />
        <small><bdi>{facts.name}</bdi></small>
      </div>
      <Who rows={[
        ["You see", `${own}, private part`],
        ["Members see", `${own}, private part`],
        ["Outsiders see", facts.mine ? `Address ${shortAddress(facts.mine)}` : "An address"],
      ]} />
      <a className="pv-inline pv-link" href={`#/g/${groupId}/members`}>See the members</a>
    </Move>
  );
}
