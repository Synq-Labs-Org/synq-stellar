import { useCallback, useEffect, useRef, useState } from "react";
import { ApiFailure, MAX_READ_RETRIES } from "./api.ts";

export interface Resource<T> {
  data: T | null;
  error: unknown;
  loading: boolean;
  reload: () => void;
  set: (data: T) => void;
}

const REVISION_QUIET_MS = 250;
const RATE_RETRY_MS = 3000;

/**
 * `key` says which resource it is; `revision` and `everyMs` refresh it in place.
 * A failed reload keeps no older data, so nothing stale looks current.
 */
export function useResource<T>(key: string, load: (signal: AbortSignal) => Promise<T>, everyMs?: number, revision = ""): Resource<T> {
  const [state, setState] = useState<{ key: string; data: T | null; error: unknown; loading: boolean }>(
    { key, data: null, error: null, loading: true });
  const [round, setRound] = useState(0);
  const loader = useRef(load);
  loader.current = load;
  const autoRetries = useRef(0);
  const lastKey = useRef(key);
  const lastRevision = useRef(revision);
  if (lastKey.current !== key || lastRevision.current !== revision) {
    autoRetries.current = 0;
    lastKey.current = key;
    lastRevision.current = revision;
  }

  const revised = useRef(revision);

  useEffect(() => {
    const abort = new AbortController();
    const read = (): void => void loader.current(abort.signal).then(
      (data) => {
        if (abort.signal.aborted) return;
        autoRetries.current = 0;
        setState({ key, data, error: null, loading: false });
      },
      (error: unknown) => {
        if (!abort.signal.aborted) setState({ key, data: null, error, loading: false });
      },
    );
    // A group's history is replayed one event at a time, and each moves the revision: read once, after they stop.
    const wait = revised.current === revision ? 0 : REVISION_QUIET_MS;
    revised.current = revision;
    const timer = wait ? setTimeout(read, wait) : undefined;
    if (!wait) read();
    return () => { clearTimeout(timer); abort.abort(); };
  }, [key, round, revision]);

  const reload = useCallback(() => {
    autoRetries.current = 0;
    setRound((n) => n + 1);
  }, []);
  useEffect(() => {
    // Polling a service the server does not have would only repeat the refusal.
    if (!everyMs || (state.error instanceof ApiFailure && state.error.code === "CAPABILITY_UNAVAILABLE")) return;
    const timer = setInterval(reload, everyMs);
    return () => clearInterval(timer);
  }, [everyMs, reload, state.error]);

  // A read refused with RATE_LIMITED without a server retry-after is tried again up to twice, then stops and stays visible.
  // When retryAfterMs is set, `api.ts`'s `limited()` has already waited and retried it.
  useEffect(() => {
    if (!(state.error instanceof ApiFailure && state.error.code === "RATE_LIMITED")) return;
    if (state.error.retryAfterMs !== null) return;
    if (autoRetries.current >= MAX_READ_RETRIES) return;
    const timer = setTimeout(() => {
      autoRetries.current += 1;
      setRound((n) => n + 1);
    }, RATE_RETRY_MS);
    return () => clearTimeout(timer);
  }, [state.error]);

  const set = useCallback((data: T) => setState({ key, data, error: null, loading: false }), [key]);
  const fresh = state.key === key;
  return { data: fresh ? state.data : null, error: fresh ? state.error : null, loading: !fresh || state.loading, reload, set };
}

/**
 * One key per distinct request: asking again after a lost answer reuses it, so the server cannot run it twice.
 * A new key is made only after a definite answer.
 */
/** `kept`: keys that outlive the page, for a request whose answer may arrive after the page has gone. */
export function useAction(kept?: Pick<Map<string, string>, "get" | "set" | "delete">): {
  busy: boolean;
  error: unknown;
  run: <T>(request: unknown, work: (key: string) => Promise<T>) => Promise<T | undefined>;
  clear: () => void;
} {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const own = useRef(new Map<string, string>());
  const keys = useRef(kept ?? own.current);
  const running = useRef(false);
  const run = useCallback(async <T,>(request: unknown, work: (key: string) => Promise<T>): Promise<T | undefined> => {
    if (running.current) return undefined;
    running.current = true;
    const digest = JSON.stringify(request);
    const key = keys.current.get(digest) ?? crypto.randomUUID();
    keys.current.set(digest, key);
    setBusy(true);
    setError(null);
    try {
      const result = await work(key);
      keys.current.delete(digest);
      return result;
    } catch (failure) {
      if (failure instanceof ApiFailure && failure.refused) keys.current.delete(digest);
      setError(failure);
      return undefined;
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, []);
  return { busy, error, run, clear: useCallback(() => setError(null), []) };
}

export function useNow(everyMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}
