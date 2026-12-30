/** The exit check of the group whose orbit is open: what to say, and whether the people are out. */
import { useCallback, useEffect, useState } from "react";
import { coinsOf, type Mode } from "../../lib/asset-groups.ts";
import { useGroupPage } from "../group/context.ts";
import { exitView, type ExitView } from "./model.ts";
import { useExitCheck } from "./useExitCheck.ts";

export function useExitPanel(open: boolean, held = false) {
  const { groupId, me, members, people, asset } = useGroupPage();
  // Only a group that holds coins has a rehearsal; the earlier kind is never asked about.
  const active = open && !!asset.group;
  const reads = useExitCheck(groupId, active);
  // The age of the last check and the wait before the next one are counted here, only while the orbit is open.
  const [, tick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => tick((n) => n + 1), 5_000);
    return () => clearInterval(timer);
  }, [active]);
  const now = Date.now();
  const [wanted, setWanted] = useState(false);
  useEffect(() => { if (!open) setWanted(false); }, [open]);
  const view: ExitView | null = !active || reads.absent ? null : exitView({
    data: reads.data, unread: reads.unread, offline: reads.offline, now, groupId, me, members, held,
    coins: coinsOf(asset.group!.mode as Mode),
    chatOf: (userId) => {
      const contact = people?.data?.contacts.find((c) => c.userId === userId);
      return contact?.chatId ? `#/people/chat/${contact.chatId}` : null;
    },
  });
  return {
    view, on: wanted && !!view,
    enter: useCallback(() => setWanted(true), []),
    leave: useCallback(() => setWanted(false), []),
    asking: reads.asking, askFailed: reads.askFailed, ask: reads.ask,
  };
}
