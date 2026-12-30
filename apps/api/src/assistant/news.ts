/**
 * Tells open pages that a turn changed: its id, group and state, never a word of it. A group question is told to the
 * members watching that group; everything else to the asker alone. Held in memory, so one API process runs the AI.
 */
import type { ServerResponse } from "node:http";
import type { TurnKind, TurnState } from "@sync-stellar/assistant/shapes";
import type { Store } from "./store.ts";

export interface Watched { readonly id: string; readonly kind: TurnKind; readonly groupId: string | null; readonly asker: string }
interface Listener {
  readonly userId: string;
  readonly groupId: string | null;
  readonly response: ServerResponse;
  /** Throws when the session or the membership is gone. */
  readonly stillAllowed: () => Promise<void>;
}

const OPEN: ReadonlySet<TurnState> = new Set<TurnState>(["QUEUED", "RUNNING"]);

export function createNews(store: Store) {
  const listeners = new Set<Listener>();
  /** Turns that may still change, with the state last told. */
  const open = new Map<string, Watched & { state: TurnState | null }>();

  const tell = async (turn: Watched, state: TurnState): Promise<void> => {
    const members = turn.kind === "GROUP" && turn.groupId !== null ? await store.activeMembers(turn.groupId) : null;
    const audience = [...listeners].filter((l) => members
      ? l.groupId === turn.groupId && members.has(l.userId)
      : l.userId === turn.asker && (l.groupId === null || l.groupId === turn.groupId));
    const data = `event: assistant\ndata: ${JSON.stringify({ turnId: turn.id, groupId: turn.groupId, state })}\n\n`;
    await Promise.all(audience.map(async (l) => {
      try { await l.stillAllowed(); } catch { return; }
      if (!l.response.writableEnded && !l.response.writableNeedDrain) l.response.write(data);
    }));
  };

  let running: Promise<void> = Promise.resolve();
  const look = async (): Promise<void> => {
    if (open.size === 0) return;
    const states = await store.turnStates([...open.keys()]);
    for (const [id, turn] of open) {
      const state = states.get(id);
      if (state === undefined) { open.delete(id); continue; }
      if (!OPEN.has(state)) open.delete(id);
      if (state !== turn.state) {
        turn.state = state;
        await tell(turn, state);
      }
    }
  };

  return {
    listen(listener: Listener): void {
      if (listener.response.writableEnded) return;
      listeners.add(listener);
      listener.response.once("close", () => listeners.delete(listener));
    },
    watch(turn: Watched): void {
      if (!open.has(turn.id)) open.set(turn.id, { ...turn, state: null });
    },
    /** Tells what has changed. One look at a time; a failure is tried again at the next. */
    refresh(): Promise<void> {
      running = running.then(look).catch(() => {});
      return running;
    },
  };
}
export type News = ReturnType<typeof createNews>;
