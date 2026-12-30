/** A minimal reader of the event stream over a real socket, for tests that need the raw frames. */
import { cookieOf, type Actor } from "../../../apps/api/test/support.ts";

/** A group's events, or with `null` the actor's own. */
export async function openStream(base: string, actor: Actor | null, groupId: string | null, lastEventId?: string, query = "") {
  const controller = new AbortController();
  const response = await fetch(`${base}${groupId === null ? "/v1/people" : `/v1/groups/${groupId}`}/events${query}`, {
    signal: controller.signal,
    headers: {
      accept: "text/event-stream", ...(actor ? { cookie: cookieOf(actor) } : {}),
      ...(lastEventId === undefined ? {} : { "last-event-id": lastEventId }),
    },
  });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  let pending: ReturnType<typeof reader.read> | null = null;
  const seqs = (): number[] => [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
  /** Reads until the predicate holds, the server ends the stream, or the time is up. */
  async function until(done: () => boolean, ms = 20_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!done() && Date.now() < deadline) {
      pending ??= reader.read();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const chunk = await Promise.race([pending, new Promise<null>((r) => { timer = setTimeout(r, deadline - Date.now(), null); })]);
      clearTimeout(timer);
      if (chunk === null) return;
      pending = null;
      if (chunk.done) return;
      text += chunk.value;
    }
  }
  return { status: response.status, type: response.headers.get("content-type") ?? "", until, seqs, text: () => text, close: () => controller.abort() };
}
