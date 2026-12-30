/**
 * Takes waiting turns and runs each in its own cage, never more than the set number at once. Questions the group sees
 * and questions only their asker sees have places of their own, so that neither ever waits for the other. Also does the
 * upkeep of the turns: ending what is over, booking requests that never settled, erasing what has expired.
 */
import { existsSync } from "node:fs";
import type { Erasing } from "@sync-stellar/assistant/postgres";
import type { Cage } from "@sync-stellar/cage";
import type { ReasonCode } from "@sync-stellar/assistant/shapes";
import type { News } from "./news.ts";
import type { ClaudeCall } from "./request.ts";
import { runTurn, STOPPING, type TurnDeps } from "./turn.ts";

export interface Timing {
  readonly tickMs: number;
  readonly sweepMs: number;
  readonly dayMs: number;
  /** The first and the longest wait before the cage is tried again. */
  readonly cageRetryMs: number;
  readonly cageRetryMaxMs: number;
}
export const TIMING: Timing = { tickMs: 1_000, sweepMs: 5_000, dayMs: 86_400_000, cageRetryMs: 30_000, cageRetryMaxMs: 600_000 };
const STOP_WAIT_MS = 5_000;

export interface RunnerOptions extends Omit<TurnDeps, "cage" | "claude" | "report"> {
  readonly claude: ClaudeCall | null;
  readonly openCage: () => Promise<Cage>;
  /** After a turn this process ran has ended, its place already free. */
  readonly ended?: (turnId: string) => Promise<void>;
  readonly erasing: Erasing;
  readonly news: News;
  /** Names this process, so that another one does not end its turns. */
  readonly owner: string;
  readonly cages: number;
  readonly timing: Timing;
  /** A code, and perhaps a turn's id. */
  readonly report: (code: string, turnId?: string) => void;
}

export function createRunner(options: RunnerOptions) {
  const { turns, budget, erasing, news, claude, timing, report } = options;
  const places = { group: options.cages - Math.floor(options.cages / 2), private: Math.floor(options.cages / 2) };
  const busy = { group: 0, private: 0 };
  const running = new Set<Promise<void>>();
  const stopping = new AbortController();
  const timers = new Set<NodeJS.Timeout>();
  let cage: Cage | null = null;
  let cageWait = timing.cageRetryMs;
  let ready = false;
  let ticking = false;
  let again = false;
  let started: Promise<void> | null = null;

  const after = (ms: number, work: () => void) => {
    if (stopping.signal.aborted) return;
    const timer = setTimeout(() => { timers.delete(timer); work(); }, ms);
    timer.unref();
    timers.add(timer);
  };
  const attempt = async (code: string, work: () => Promise<unknown>): Promise<boolean> => {
    try {
      await work();
      return true;
    } catch {
      report(code);
      return false;
    }
  };

  const open = async (): Promise<void> => {
    try {
      if (!existsSync(options.bundle)) throw new Error("no worker");
      cage = await options.openCage();
      cageWait = timing.cageRetryMs;
      kick();
    } catch {
      report("CAGE_UNAVAILABLE");
      after(cageWait, () => void open());
      cageWait = Math.min(cageWait * 2, timing.cageRetryMaxMs);
    }
  };

  const tick = async (): Promise<void> => {
    if (ticking) { again = true; return; }
    ticking = true;
    try {
      do {
        again = false;
        for (const sort of ["group", "private"] as const) {
          while (ready && cage && claude && !stopping.signal.aborted && busy[sort] < places[sort]) {
            const claimed = await turns.claim(options.owner, sort === "group" ? "GROUP" : "PRIVATE");
            if (!claimed) break;
            busy[sort]++;
            news.watch(claimed);
            void news.refresh();
            const run: Promise<void> = runTurn({ ...options, cage, claude, report }, claimed, stopping.signal)
              .finally(() => { busy[sort]--; void news.refresh(); kick(); })
              .then(() => options.ended?.(claimed.id))
              .finally(() => running.delete(run));
            running.add(run);
          }
        }
      } while (again);
    } catch {
      report("CLAIM_FAILED");
    } finally {
      ticking = false;
    }
  };
  const kick = () => void tick();

  const every = (ms: number, work: () => Promise<unknown>) => after(ms, () => void work().finally(() => every(ms, work)));
  const sweep = async () => {
    await attempt("END_OVERDUE_FAILED", () => turns.endOverdue());
    await attempt("END_CALLS_FAILED", () => budget.endDeadCalls());
    await news.refresh();
  };

  /** Nothing is taken until what an earlier run of this process left has been closed. */
  const begin = async (): Promise<void> => {
    if (!await attempt("END_INTERRUPTED_FAILED", () => turns.endInterrupted(options.owner))) {
      after(timing.sweepMs, () => void begin());
      return;
    }
    ready = true;
    await sweep();
    await attempt("ERASE_FAILED", () => erasing.eraseLeftovers());
    kick();
  };

  return {
    /** Why no question can be answered just now, or null. */
    off: (): Extract<ReasonCode, "NOT_SET_UP" | "CAGE_UNAVAILABLE"> | null => !claude ? "NOT_SET_UP" : !cage ? "CAGE_UNAVAILABLE" : null,
    kick,
    start(): void {
      if (started) return;
      started = (async () => {
        if (claude) await open();
        await begin();
      })();
      every(timing.tickMs, tick);
      every(timing.sweepMs, sweep);
      every(timing.dayMs, () => attempt("ERASE_FAILED", () => erasing.eraseLeftovers()));
    },
    async stop(): Promise<void> {
      stopping.abort(STOPPING);
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled([...running, started]),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, STOP_WAIT_MS); }),
      ]);
      clearTimeout(timer);
      // Whatever is still marked as running here will never be finished by anybody.
      await attempt("END_INTERRUPTED_FAILED", () => turns.endInterrupted(options.owner));
      await attempt("END_CALLS_FAILED", () => budget.endDeadCalls());
    },
  };
}
export type Runner = ReturnType<typeof createRunner>;
