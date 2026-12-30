/** The members page as a view: the faces, the person opened, and adding people. It reads and signs nothing itself. */
import { useState, type ReactNode } from "react";
import type { PeopleLive } from "../../lib/usePeople.ts";
import type { Member } from "../../types.ts";
import { Pill } from "../../ui/components.tsx";
import { Icon } from "../../ui/icons.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import { AddPeople } from "../AddPeople.tsx";
import { useMemberLeaving } from "../leaving/members.tsx";
import { Faces } from "./Faces.tsx";
import type { Entry } from "./model.ts";
import { PersonSheet } from "./PersonSheet.tsx";
import "./members-tab.css";

export function People({ groupId, members, entries, isCreator, people, actions, signing = false }: {
  groupId: string; members: readonly Member[]; entries: readonly Entry[]; isCreator: boolean; people?: PeopleLive | undefined;
  /** What can be done about the person opened, besides writing to them. */
  actions?: (entry: Entry) => ReactNode;
  /** While something is being signed no sheet of this page stands under it. The person stays chosen. */
  signing?: boolean;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const entry = entries.find((e) => e.key === open);
  const leaving = useMemberLeaving();
  return (
    <div className="group-members">
      <Faces entries={entries} onOpen={setOpen} />
      {isCreator && people && <Pill kind="sur" className="members-add" onClick={() => setAdding(true)}><Icon name="plus" />Add people</Pill>}
      {adding && people && !signing && (
        <Sheet title="Add people" onClose={() => setAdding(false)}>
          <AddPeople groupId={groupId} members={members} people={people} plain />
        </Sheet>
      )}
      {entry && !signing && (
        <PersonSheet entry={entry} onClose={() => setOpen(null)}>
          {!entry.you && entry.chatId && <Pill kind="pri" href={`#/people/chat/${entry.chatId}`}>Message</Pill>}
          {actions?.(entry)}
          {leaving.action(entry, () => setOpen(null))}
        </PersonSheet>
      )}
      {leaving.line}
    </div>
  );
}
