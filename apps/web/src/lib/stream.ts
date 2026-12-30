/**
 * The live streams: a group's events, and a member's own people events. It reads server-sent events with fetch, not EventSource, so that the resume cursor can be set
 * and a refusal can be told apart from a dropped connection.
 */
import { eventSchema, peopleEventSchema, type ChatEvent, type PeopleEvent } from "@sync-stellar/schemas";
import { failureOf, pathOf } from "./api.ts";
import { announceAssistantNews, announceMemoryNews } from "./assistant.ts";

export type StreamState = "connecting" | "live" | "reconnecting";
export type StreamEnd = "session" | "access";

export interface StreamHandlers<E = ChatEvent> {
  onEvent(event: E): void;
  onState(state: StreamState): void;
  /** The stream will not reconnect. */
  onEnd(reason: StreamEnd): void;
  /** What came after the cursor is no longer kept. The stream stops: read the state again and open a new one. */
  onExpired?(): void;
}

export interface StreamOptions {
  fetch?: typeof fetch;
  /** Silence longer than this means the connection is dead. The server sends a heartbeat every 10 seconds. */
  idleMs?: number;
  minDelayMs?: number;
  maxDelayMs?: number;
}

const SESSION_CODES = new Set(["UNAUTHENTICATED", "SESSION_EXPIRED"]);
const ACCESS_CODES = new Set(["GROUP_NOT_FOUND", "RESOURCE_NOT_FOUND"]);
const endOf = (code: string): StreamEnd | null => (SESSION_CODES.has(code) ? "session" : ACCESS_CODES.has(code) ? "access" : null);

export interface SseMessage { event: string; id: string | null; data: string }

/** Feed chunks of the body in; complete messages come out. Comments and `retry` are ignored. */
export function sseParser(emit: (message: SseMessage) => void): (chunk: string) => void {
  let buffer = "";
  let event = "";
  let id: string | null = null;
  let data: string[] = [];
  return (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at).replace(/\r$/, "");
      buffer = buffer.slice(at + 1);
      if (line === "") {
        if (data.length) emit({ event: event || "message", id, data: data.join("\n") });
        event = ""; id = null; data = [];
        continue;
      }
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "data") data.push(value);
      else if (field === "event") event = value;
      else if (field === "id") id = value;
    }
  };
}

/** Returns a function that closes the stream. */
export function openEventStream(groupId: string, handlers: StreamHandlers, options: StreamOptions = {}): () => void {
  return openStream(pathOf("events", { id: groupId }), (data) => {
    const event = eventSchema.safeParse(data);
    return event.success && event.data.groupId === groupId ? event.data : null;
  }, null, handlers, options);
}

/** The member's own stream: direct messages and changes to contacts, requests and invitations, after `cursor`. */
export function openPeopleStream(cursor: string, handlers: StreamHandlers<PeopleEvent>, options: StreamOptions = {}): () => void {
  return openStream(pathOf("peopleEvents"), (data) => peopleEventSchema.safeParse(data).data ?? null, cursor, handlers, options);
}

/** One reconnecting, resuming server-sent event stream. `read` returns null for what is not ours to show. */
function openStream<E>(path: string, read: (data: unknown) => E | null, from: string | null, handlers: StreamHandlers<E>, options: StreamOptions): () => void {
  const request = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const idleMs = options.idleMs ?? 30_000;
  const minDelay = options.minDelayMs ?? 1000;
  const maxDelay = options.maxDelayMs ?? 30_000;
  const closed = new AbortController();
  let cursor: string | null = from;
  let delay = minDelay;

  const finish = (reason: StreamEnd): void => {
    closed.abort();
    handlers.onEnd(reason);
  };

  /** A cursor the server cannot resume from: the owner starts over, or else everything kept is replayed. */
  const lostPlace = (code: string): void => {
    if (code === "CURSOR_EXPIRED" && handlers.onExpired) {
      closed.abort();
      handlers.onExpired();
    } else if (code === "CURSOR_INVALID" || code === "CURSOR_EXPIRED") cursor = null;
  };

  /** One connection. Resolves when it should be reopened. */
  async function connect(): Promise<void> {
    const connection = new AbortController();
    const abort = (): void => connection.abort();
    closed.signal.addEventListener("abort", abort);
    let idle: ReturnType<typeof setTimeout> | undefined;
    const alive = (): void => {
      clearTimeout(idle);
      idle = setTimeout(abort, idleMs);
    };
    try {
      alive();
      const response = await request(path, {
        headers: { accept: "text/event-stream", ...(cursor === null ? {} : { "last-event-id": cursor }) },
        credentials: "same-origin",
        signal: connection.signal,
      });
      if (!response.ok || !response.body) {
        const failure = await failureOf(response);
        const end = endOf(failure.code);
        if (end) finish(end);
        else lostPlace(failure.code);
        return;
      }
      handlers.onState("live");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let ended = false;
      const feed = sseParser((message) => {
        if (closed.signal.aborted || ended) return;
        let parsed: unknown;
        try { parsed = JSON.parse(message.data); } catch { return; }
        if (message.event === "end") {
          ended = true;
          const code = String((parsed as { code?: unknown } | null)?.code);
          const end = endOf(code);
          if (end) finish(end);
          else lostPlace(code);
          return;
        }
        // Only says that something about Sync changed. It has no id and moves no cursor.
        if (message.event === "assistant") {
          announceAssistantNews(parsed);
          return;
        }
        if (message.event === "memory") {
          announceMemoryNews(parsed);
          return;
        }
        // A message whose words were erased, sent again in its place. It has no id and moves no cursor.
        if (message.event === "erased") {
          const event = read(parsed);
          if (event !== null) handlers.onEvent(event);
          return;
        }
        const id = message.id;
        if (id === null || !/^(0|[1-9][0-9]{0,17})$/.test(id)) return;
        // A replay after reconnecting may repeat what we already have.
        if (cursor !== null && BigInt(id) <= BigInt(cursor)) return;
        cursor = id;
        delay = minDelay;
        const event = read(parsed);
        if (event !== null) handlers.onEvent(event);
      });
      // Aborting a fetch also errors its reader in browsers; cancelling covers any other source.
      connection.signal.addEventListener("abort", () => void reader.cancel().catch(() => {}));
      while (!closed.signal.aborted && !ended) {
        const { done, value } = await reader.read();
        if (done) break;
        alive();
        feed(decoder.decode(value, { stream: true }));
      }
    } finally {
      clearTimeout(idle);
      closed.signal.removeEventListener("abort", abort);
    }
  }

  void (async () => {
    handlers.onState("connecting");
    while (!closed.signal.aborted) {
      await connect().catch(() => {});
      if (closed.signal.aborted) return;
      handlers.onState("reconnecting");
      await new Promise<void>((resolve) => {
        const done = (): void => { clearTimeout(timer); closed.signal.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, delay);
        closed.signal.addEventListener("abort", done);
      });
      delay = Math.min(delay * 2, maxDelay);
    }
  })();

  return () => closed.abort();
}
