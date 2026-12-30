import { useCallback, useEffect, useState } from "react";
import { api } from "./api.ts";
import { codeOf, explain } from "./messages.ts";
import { usernameProblem } from "./names.ts";

export type Availability =
  | { state: "empty" | "checking" | "available" | "taken" | "reserved" | "wait" }
  | { state: "invalid"; reason: string }
  | { state: "unchecked"; reason: string };

export const PAUSE_MS = 400;

/**
 * Whether a normalised username can be chosen, asked after a short pause. An answer belongs to the name it was asked
 * for, so an old one is never shown for a newer name. `refuse` records what the server said when the name was used.
 */
export function useAvailability(name: string): { availability: Availability; recheck: () => void; refuse: (state: "taken" | "reserved" | "wait") => void } {
  const [answer, setAnswer] = useState<{ name: string; availability: Availability } | null>(null);
  const [round, setRound] = useState(0);
  const problem = name ? usernameProblem(name) : null;

  useEffect(() => {
    if (!name || usernameProblem(name)) return;
    const abort = new AbortController();
    const settle = (availability: Availability): void => { if (!abort.signal.aborted) setAnswer({ name, availability }); };
    const timer = setTimeout(() => {
      api("usernameCheck", { params: { name }, signal: abort.signal }).then(
        ({ status }) => settle(status === "INVALID" ? { state: "invalid", reason: "The server does not allow this name." }
          : { state: status === "AVAILABLE" ? "available" : status === "TAKEN" ? "taken" : status === "WAIT" ? "wait" : "reserved" }),
        (error: unknown) => settle({ state: "unchecked", reason: explain(codeOf(error)) }),
      );
    }, PAUSE_MS);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [name, round]);

  const availability: Availability = !name ? { state: "empty" }
    : problem ? { state: "invalid", reason: problem }
      : answer?.name === name ? answer.availability : { state: "checking" };
  const recheck = useCallback(() => { setAnswer(null); setRound((n) => n + 1); }, []);
  const refuse = useCallback((state: "taken" | "reserved" | "wait") => setAnswer({ name, availability: { state } }), [name]);
  return { availability, recheck, refuse };
}
