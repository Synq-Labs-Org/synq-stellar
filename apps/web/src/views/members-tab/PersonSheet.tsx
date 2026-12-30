/** One person of the group, in a side sheet. What can be done about them is handed in. */
import { useState, type ReactNode } from "react";
import { dateTime } from "../../lib/network.ts";
import { Icon } from "../../ui/icons.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import { Until } from "../../ui/Person.tsx";
import { AmountRows, RingFace } from "../group/parts.tsx";
import { STANDING_WORDS, type Entry } from "./model.ts";
import "./members-tab.css";

function partWords(entry: Entry): string | null {
  if (entry.standing === "invited") return "Invited. Not joined yet.";
  if (entry.part.kind === "known") return `${entry.part.text} of the group`;
  return entry.part.kind === "reading" ? "Reading their part…" : entry.part.kind === "unknown" ? "Their part is not known" : null;
}

export function PersonSheet({ entry, onClose, children }: { entry: Entry; onClose: () => void; children?: ReactNode }) {
  const [shown, setShown] = useState(false);
  const known = entry.part.kind === "known" ? entry.part : null;
  const words = entry.standing === "invited" ? null : STANDING_WORDS[entry.standing];
  const rows: [string, ReactNode][] = [];
  if (entry.role) rows.push(["Role", entry.role === "CREATOR" ? "Creator" : "Member"]);
  if (entry.joined) rows.push(["Joined", entry.joined]);
  if (entry.privatePart) rows.push(["Private part", "Outside the group it is only an address"]);
  if (entry.until) rows.push(["Invitation", <span key="until" title={dateTime(entry.until)}><Until at={entry.until} /></span>]);
  if (entry.standing !== "invited") {
    rows.push(["Account address", entry.address
      ? <button key="address" type="button" className="member-more" aria-expanded={shown} onClick={() => setShown((s) => !s)}>{shown ? "Hide" : "Show"}<Icon name="chevron" size={14} /></button>
      : "No smart account"]);
  }
  return (
    <Sheet title="Member" onClose={onClose}>
      <div className="member-sheet">
        <RingFace person={{ userId: entry.userId ?? entry.key, displayName: entry.name, photo: entry.photo ?? null }} size={112} part={known?.shares} whole={known?.whole} />
        <h3><bdi>{entry.you ? "You" : entry.name}</bdi></h3>
        {partWords(entry) && <p>{partWords(entry)}</p>}
        {words && <p className="member-standing">{words}</p>}
        {rows.length > 0 && <AmountRows rows={rows} />}
        {shown && entry.address && <code className="member-address">{entry.address}</code>}
        {children && <div className="member-actions">{children}</div>}
      </div>
    </Sheet>
  );
}
