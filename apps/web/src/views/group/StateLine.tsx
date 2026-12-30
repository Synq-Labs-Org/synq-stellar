/** The one line under the header when there is a next step. */
import { stateLine, type Section } from "../../lib/group-stage.ts";
import { Isolated } from "../../ui/Isolated.tsx";
import { useGroupPage } from "./context.ts";
import { useGroupStage } from "./stage.ts";
import { sectionOf } from "./section.ts";
import "./frame.css";

export function StateLine() {
  const { groupId, tab, me, members, names } = useGroupPage();
  const stage = useGroupStage();
  const section: Section | null = sectionOf(tab);
  const mine = members.find((m) => m.userId === me)?.smartAccount ?? "";
  const nameOf = (address: string): string => {
    const member = members.find((m) => m.smartAccount === address);
    return !member ? "one more" : member.userId === me ? "you" : names(member.userId);
  };
  const line = section && stateLine(stage, section, mine, nameOf);
  return (
    <div className="state-line" role="status">
      {line && (line.to
        ? <a href={`#/g/${groupId}/${line.to === "money" ? "vault" : "mandate"}`}><bdi><Isolated>{line.text}</Isolated></bdi><span aria-hidden="true">›</span></a>
        : <p><bdi><Isolated>{line.text}</Isolated></bdi></p>)}
    </div>
  );
}
