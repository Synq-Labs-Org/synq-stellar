/**
 * What the members page adds for leaving and removing: the quiet line under the list, the button in a person's sheet and
 * the questions they open. Everything it needs about the group comes from the group's page; outside one it adds nothing.
 */
import { useContext, useState, type ReactNode } from "react";
import { GroupPageContext } from "../group/context.ts";
import type { Entry } from "../members-tab/model.ts";
import { LeaveGroup } from "./LeaveGroup.tsx";
import { Glyph } from "./parts.tsx";
import { RemoveMember } from "./RemoveMember.tsx";
import { removed } from "./words.ts";
import "./leaving.css";

export interface MemberLeaving {
  /** Under the list. */
  line: ReactNode;
  /** In the sheet of the person opened. `close` shuts that sheet before a question opens. */
  action: (entry: Entry, close: () => void) => ReactNode;
}

const inGroup = (entry: Entry): boolean => entry.standing !== "invited" && entry.standing !== "former" && entry.userId !== null;

export function useMemberLeaving(): MemberLeaving {
  const page = useContext(GroupPageContext);
  const [leaving, setLeaving] = useState(false);
  const [removing, setRemoving] = useState<Entry | null>(null);
  const [said, setSaid] = useState("");
  if (!page) return { line: null, action: () => null };
  const { groupId, name, me, members, isCreator } = page;
  // The longest-standing member takes over, and the server lists members in the order they joined.
  const heir = isCreator ? members.find((m) => m.userId !== me)?.displayName ?? null : null;
  const ask = (close: () => void) => { close(); setSaid(""); };

  return {
    line: (
      <>
        <button type="button" className="leave-line" onClick={() => { setSaid(""); setLeaving(true); }}><Glyph name="leave" size={17} />Leave group</button>
        <p className="said" role="status">{said}</p>
        {leaving && <LeaveGroup groupId={groupId} name={name} heir={heir} onClose={() => setLeaving(false)} />}
        {removing && (
          <RemoveMember groupId={groupId} userId={removing.userId!} name={removing.name} chatId={removing.chatId ?? null}
            onClose={() => setRemoving(null)} onRemoved={() => { setSaid(removed(removing.name)); setRemoving(null); }} />
        )}
      </>
    ),
    action: (entry, close) => !inGroup(entry) ? null : entry.you
      ? <button type="button" className="q-do leave-own" onClick={() => { ask(close); setLeaving(true); }}>Leave group</button>
      : <button type="button" className="leave-line remove" onClick={() => { ask(close); setRemoving(entry); }}>Remove from group</button>,
  };
}
