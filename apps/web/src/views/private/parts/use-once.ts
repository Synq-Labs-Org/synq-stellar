/** One press at a time: a second one while the first is under way does nothing. */
import { useCallback, useRef, useState } from "react";

export function useOnce(): [busy: boolean, run: (work: () => Promise<unknown>) => void] {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const run = useCallback((work: () => Promise<unknown>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    void work().finally(() => { running.current = false; setBusy(false); });
  }, []);
  return [busy, run];
}
