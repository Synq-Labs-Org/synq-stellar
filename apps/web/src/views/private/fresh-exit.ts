/**
 * After private money went into a group, or a part came out, the group's last exit check says nothing of it. A new one
 * is asked for, so that the group's screens are right within a minute. Where one began too lately to be run again, it is
 * asked for once more as soon as it may be. Nothing is signed, and a failure here is nobody's: the daily check remains.
 */
import { useEffect, useRef } from "react";
import { api } from "../../lib/api.ts";
import type { ActionView } from "../../lib/private/types.ts";

/** Asked already in this tab: a reload shows the same ended action again. */
const ASKED = "sync-exit-asked:";
const once = (id: string): boolean => {
  try {
    if (sessionStorage.getItem(ASKED + id)) return false;
    sessionStorage.setItem(ASKED + id, "1");
  } catch { /* asked again at worst, which the server limits */ }
  return true;
};

export function useFreshExitCheck(actions: Readonly<Partial<Record<string, ActionView>>>): void {
  const later = useRef<ReturnType<typeof setTimeout>[]>([]);
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => { gone.current = true; later.current.forEach(clearTimeout); later.current = []; };
  }, []);
  useEffect(() => {
    for (const action of Object.values(actions)) {
      if (!action?.groupId || action.step !== "DONE" || (action.kind !== "groupIn" && action.kind !== "groupOut") || !once(action.id)) continue;
      const id = action.groupId;
      const ask = () => api("askExitCheck", { params: { id }, body: {}, key: crypto.randomUUID() });
      void ask().then((check) => {
        // The answer is an older check's, begun before this move: not one that is running now.
        const wait = check.canAskAt && !check.checking ? Date.parse(check.canAskAt) - Date.now() : 0;
        if (wait > 0 && !gone.current) later.current.push(setTimeout(() => void ask().catch(() => {}), wait + 1000));
      }).catch(() => {});
    }
  }, [actions]);
}
