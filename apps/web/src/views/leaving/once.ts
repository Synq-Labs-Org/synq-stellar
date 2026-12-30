/**
 * One press, one request. Within a tab a press while one is on its way does nothing; across tabs a browser lock is held
 * for as long as the request is out.
 */
import { useCallback, useRef } from "react";

export const ELSEWHERE_BUSY = Symbol("elsewhere");

export async function alone<T>(name: string, work: () => Promise<T>): Promise<T | typeof ELSEWHERE_BUSY> {
  const locks = typeof navigator === "object" ? navigator.locks : undefined;
  // A browser without locks has only the one-press rule of this tab, and the server's own refusal of a second one.
  if (!locks) return work();
  return locks.request(name, { ifAvailable: true }, (lock) => (lock ? work() : ELSEWHERE_BUSY));
}

/** Runs `work` only if nothing of this component's is already running. */
export function useOnce(): (work: () => Promise<void>) => Promise<void> {
  const busy = useRef(false);
  return useCallback(async (work) => {
    if (busy.current) return;
    busy.current = true;
    try { await work(); } finally { busy.current = false; }
  }, []);
}
