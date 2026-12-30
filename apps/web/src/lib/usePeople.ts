/** The member's contacts, requests and chats, read once and kept current by their own stream. */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatMessage, People, PeopleEvent } from "@sync-stellar/schemas";
import { api, sessionLost } from "./api.ts";
import { useResource, type Resource } from "./hooks.ts";
import { openPeopleStream, type StreamState } from "./stream.ts";

export interface PeopleLive extends Resource<People> {
  stream: StreamState;
  /** Hears each direct message as it arrives. */
  listen: (hear: (message: ChatMessage) => void) => () => void;
}

export function usePeople(open: typeof openPeopleStream = openPeopleStream): PeopleLive {
  const [revision, setRevision] = useState(0);
  const resource = useResource("people", (signal) => api("people", { signal }), undefined, String(revision));
  const [stream, setStream] = useState<StreamState>("connecting");
  const listeners = useRef(new Set<(message: ChatMessage) => void>());
  // An action asks to read again and the stream announces the same change: together they are one read, so that the
  // server's request limit is not spent twice.
  const again = useRef<ReturnType<typeof setTimeout>>(undefined);
  const reload = useCallback(() => {
    clearTimeout(again.current);
    again.current = setTimeout(() => setRevision((n) => n + 1), 150);
  }, []);
  useEffect(() => () => clearTimeout(again.current), []);
  const [from, setFrom] = useState<string | null>(null);
  // The stream starts where the first answer ends, so nothing falls between the two.
  const latest = resource.data;
  /** The answer whose cursor was too old to resume from: the next stream waits for a newer one. */
  const stale = useRef<People | null>(null);
  useEffect(() => { if (from === null && latest && latest !== stale.current) setFrom(latest.cursor); }, [from, latest]);
  const known = useRef<People | null>(null);
  known.current = latest;

  useEffect(() => {
    if (from === null) return;
    let interrupted = false;
    const close = open(from, {
      onEvent: (event: PeopleEvent) => {
        if (event.message) for (const hear of listeners.current) hear(event.message);
        reload();
      },
      onState: (state) => {
        setStream(state);
        if (state === "reconnecting") interrupted = true;
        else if (state === "live" && interrupted) { interrupted = false; reload(); }
      },
      onEnd: (reason) => { if (reason === "session") sessionLost(); },
      onExpired: () => {
        stale.current = known.current;
        setFrom(null);
        reload();
      },
    });
    return close;
  }, [from, open, reload]);

  const listen = useCallback((hear: (message: ChatMessage) => void) => {
    listeners.current.add(hear);
    return () => { listeners.current.delete(hear); };
  }, []);
  return { ...resource, reload, stream, listen };
}

/** What waits for the member: requests, invitations and unread messages. */
export const waiting = (people: People | null): number => (people ? people.unread.requests + people.unread.messages : 0);
