/**
 * The last rehearsal, read while the orbit is open. It is asked for again only while one is running: every few seconds,
 * more slowly after half a minute, and not at all while the page is hidden, offline or left.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ExitCheck } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../../lib/api.ts";
import { useAction } from "../../lib/hooks.ts";
import { useOnline } from "../../lib/online.ts";

export const POLL_MS = 3_000;
export const SLOW_MS = 10_000;
export const SLOW_AFTER_MS = 30_000;

export interface ExitReads {
  data: ExitCheck | null;
  /** The last read failed, and nothing older is kept. */
  unread: boolean;
  /** The server has no such thing: nothing is shown. */
  absent: boolean;
  offline: boolean;
  asking: boolean;
  /** Why the last ask did not come back: refused, or no answer at all. */
  askFailed: "refused" | "lost" | null;
  ask: () => void;
}

export function useExitCheck(groupId: string, active: boolean): ExitReads {
  const online = useOnline();
  const [read, setRead] = useState<{ group: string; data: ExitCheck | null; error: unknown }>({ group: groupId, data: null, error: null });
  const [round, setRound] = useState(0);
  const action = useAction();
  /** When the running rehearsal was first seen, and null while none is. Kept through a failed read. */
  const since = useRef<number | null>(null);
  /** Moves when something newer than a read in flight is known. */
  const version = useRef(0);

  const take = useCallback((data: ExitCheck) => {
    since.current = data.checking ? since.current ?? Date.now() : null;
    setRead({ group: groupId, data, error: null });
  }, [groupId]);

  useEffect(() => {
    if (!active || !online) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = new AbortController();
    const again = (): void => {
      clearTimeout(timer);
      if (!live || since.current === null || document.visibilityState === "hidden") return;
      timer = setTimeout(load, Date.now() - since.current < SLOW_AFTER_MS ? POLL_MS : SLOW_MS);
    };
    function load(): void {
      const at = version.current;
      api("exitCheck", { params: { id: groupId }, signal: abort.signal }).then(
        (data) => { if (live && at === version.current) { take(data); again(); } },
        (error: unknown) => { if (live && at === version.current) { setRead({ group: groupId, data: null, error }); again(); } },
      );
    }
    const seen = (): void => { clearTimeout(timer); if (document.visibilityState !== "hidden") load(); };
    document.addEventListener("visibilitychange", seen);
    load();
    return () => { live = false; clearTimeout(timer); abort.abort(); document.removeEventListener("visibilitychange", seen); };
  }, [groupId, active, online, round, take]);

  const ask = useCallback(() => {
    void action.run(["exit-check", groupId], async (key) => {
      version.current += 1;
      try {
        const data = await api("askExitCheck", { params: { id: groupId }, body: {}, key });
        version.current += 1;
        since.current = null;
        take(data);
      } finally {
        // Whatever came back, or nothing: the server's own word is read again, and polling starts from it.
        setRound((n) => n + 1);
      }
    });
  }, [action.run, groupId, take]);

  const fresh = active && read.group === groupId;
  const data = fresh ? read.data : null;
  const error = fresh ? read.error : null;
  const failure = action.error;
  return {
    data, unread: error !== null, absent: error instanceof ApiFailure && error.code === "CAPABILITY_UNAVAILABLE",
    offline: !online, asking: action.busy,
    askFailed: failure === null || data?.checking ? null : failure instanceof ApiFailure && failure.refused ? "refused" : "lost",
    ask,
  };
}
