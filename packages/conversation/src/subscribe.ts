import type { Pool, PoolClient } from "pg";
import { readErasures, type StreamedEvent } from "./erase.ts";
import { NOTIFY_CHANNEL, readEvents } from "./events.ts";
import { memberKey, readMemberEvents, type MemberEvent } from "./member-events.ts";

export interface SubscribeOptions {
  /** Last-Event-ID: the last sequence number the client has. */
  readonly after?: string;
  readonly signal?: AbortSignal;
}

export interface EventHub {
  /**
   * Replay from the cursor, then live events, in order and without gaps. The SSE handler writes `event.seq` as the SSE id.
   * Membership is checked again on every read, so the stream throws GROUP_NOT_FOUND once access ends.
   * A message erased since it could first have been sent comes again, marked `erasure`; on a new connection all of them do.
   */
  subscribe(userId: string, groupId: string, options?: SubscribeOptions): AsyncGenerator<StreamedEvent, void, void>;
  /** The same, for one member's own direct messages and changes. */
  subscribeMember(userId: string, options?: SubscribeOptions): AsyncGenerator<MemberEvent, void, void>;
  close(): Promise<void>;
}

/**
 * One LISTEN connection shared by all subscribers. A notification only wakes a reader; the events always come from
 * `readEvents`. If the listener is lost, polling still delivers and the next wait reconnects.
 */
export function createEventHub(pool: Pool, options: { pollMs?: number } = {}): EventHub {
  const pollMs = options.pollMs ?? 2000;
  const wakers = new Map<string, Set<() => void>>();
  let listener: Promise<(() => void) | null> | null = null;
  let closed = false;

  const wake = (key: string): void => { for (const waker of [...(wakers.get(key) ?? [])]) waker(); };

  /** Resolves to a function that drops the connection. It is safe to call twice: pg throws on a second release. */
  async function connect(): Promise<(() => void) | null> {
    let drop: (() => void) | undefined;
    try {
      const client: PoolClient = await pool.connect();
      let released = false;
      drop = () => {
        if (released) return;
        released = true;
        listener = null;
        client.release(true);
      };
      client.on("notification", (note) => { if (note.payload) wake(note.payload); });
      // Stays attached after release, because a dying connection can still report an error.
      client.on("error", drop);
      await client.query(`LISTEN ${NOTIFY_CHANNEL}`);
      return drop;
    } catch {
      drop?.();
      listener = null;
      return null;
    }
  }

  /** `key` is what a notification names; `read` returns what follows the cursor, checking access each time. */
  async function* follow<T extends { seq: string; erasure?: true }>(key: string, read: (after: string) => Promise<{ events: T[] }>, subscribeOptions: SubscribeOptions) {
      const { signal } = subscribeOptions;
      let cursor = subscribeOptions.after ?? "0";
      while (!closed && !signal?.aborted) {
        listener ??= connect();
        await listener;
        // Register before reading, so a commit between the read and the wait is not missed.
        let woken = false;
        let resolve: () => void = () => {};
        const waker = (): void => { woken = true; resolve(); };
        let set = wakers.get(key);
        if (!set) wakers.set(key, (set = new Set()));
        set.add(waker);
        signal?.addEventListener("abort", waker, { once: true });
        try {
          const page = await read(cursor);
          for (const event of page.events) {
            if (signal?.aborted) return;
            yield event;
            if (!event.erasure) cursor = event.seq;
          }
          if (page.events.length === 0 && !woken && !closed && !signal?.aborted) {
            await new Promise<void>((done) => {
              const timer = setTimeout(done, pollMs);
              resolve = () => { clearTimeout(timer); done(); };
            });
          }
        } finally {
          signal?.removeEventListener("abort", waker);
          set.delete(waker);
          if (set.size === 0 && wakers.get(key) === set) wakers.delete(key);
        }
      }
  }

  /** The next events after the cursor, then whatever of the messages up to there has been erased and not yet said. */
  function groupReader(userId: string, groupId: string) {
    let told = "0";
    return async (after: string): Promise<{ events: StreamedEvent[] }> => {
      const page = await readEvents(pool, userId, groupId, { after });
      const { erased, upTo } = await readErasures(pool, userId, groupId, told, page.events.at(-1)?.seq ?? after);
      told = upTo;
      return { events: [...page.events, ...erased] };
    };
  }

  return {
    subscribe: (userId, groupId, options = {}) => follow(groupId, groupReader(userId, groupId), options),
    subscribeMember: (userId, options = {}) => follow(memberKey(userId), (after) => readMemberEvents(pool, userId, { after }), options),
    async close() {
      closed = true;
      for (const key of [...wakers.keys()]) wake(key);
      const drop = await listener;
      drop?.();
      listener = null;
    },
  };
}
