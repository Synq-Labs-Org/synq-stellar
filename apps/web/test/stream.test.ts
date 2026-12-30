import { afterEach, describe, expect, it, vi } from "vitest";
import { openEventStream, sseParser, type StreamEnd, type StreamState } from "../src/lib/stream.ts";
import { chatEvent, GROUP, OTHER, refusal } from "./helpers.ts";

const record = (seq: string) => `id: ${seq}\ndata: ${JSON.stringify(chatEvent(seq))}\n\n`;

/** A response whose body sends the chunks and then either closes or stays open. */
function body(chunks: string[], keepOpen = false): Response {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      if (!keepOpen) controller.close();
    },
  }), { status: 200 });
}

function run(replies: (() => Response | Promise<Response>)[], idleMs = 30_000) {
  const cursors: (string | undefined)[] = [];
  const seen: string[] = [];
  const states: StreamState[] = [];
  const ends: StreamEnd[] = [];
  const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
    cursors.push((init!.headers as Record<string, string>)["last-event-id"]);
    const reply = replies.shift();
    return reply ? reply() : body([], true);
  });
  const close = openEventStream(GROUP, {
    onEvent: (e) => seen.push(e.seq), onState: (s) => states.push(s), onEnd: (r) => ends.push(r),
  }, { fetch: fetcher as typeof fetch, minDelayMs: 1, maxDelayMs: 2, idleMs });
  return { cursors, seen, states, ends, fetcher, close };
}

let stop = (): void => {};
afterEach(() => stop());

describe("event stream", () => {
  it("parses records split across chunks and ignores heartbeats and retry", () => {
    const out: string[] = [];
    const feed = sseParser((m) => out.push(`${m.id}:${m.data}`));
    for (const chunk of ["retry: 3000\n\n: heart", "beat\n\nid: 1\r\nda", "ta: {}\r\n\r\n"]) feed(chunk);
    expect(out).toEqual(["1:{}"]);
  });

  it("resumes from the last event ID after a drop, without duplicates", async () => {
    const s = run([
      () => body([record("1"), record("2")]),
      () => { throw new TypeError("network down"); },
      () => refusal("INTERNAL", 500),
      () => body([record("2"), record("3")], true),
    ]);
    stop = s.close;
    await vi.waitFor(() => expect(s.seen).toEqual(["1", "2", "3"]));
    expect(s.cursors.slice(0, 4)).toEqual([undefined, "2", "2", "2"]);
    expect(s.states).toContain("reconnecting");
    expect(s.states.at(-1)).toBe("live");
  });

  it("reconnects when the connection goes silent", async () => {
    const s = run([() => body([record("4")], true)], 20);
    stop = s.close;
    await vi.waitFor(() => expect(s.cursors.length).toBeGreaterThan(1));
    expect(s.cursors[1]).toBe("4");
  });

  it("drops the cursor when the server refuses it", async () => {
    const s = run([() => body([record("9")]), () => refusal("CURSOR_INVALID", 400)]);
    stop = s.close;
    await vi.waitFor(() => expect(s.cursors.length).toBeGreaterThan(2));
    expect(s.cursors.slice(0, 3)).toEqual([undefined, "9", undefined]);
  });

  it("ignores events of another group and unreadable records", async () => {
    const stray = `id: 1\ndata: ${JSON.stringify({ ...chatEvent("1"), groupId: OTHER })}\n\n`;
    const s = run([() => body([stray, "id: 2\ndata: not json\n\n", record("3")], true)]);
    stop = s.close;
    await vi.waitFor(() => expect(s.seen).toEqual(["3"]));
  });

  it.each([
    ["GROUP_NOT_FOUND", "access"], ["SESSION_EXPIRED", "session"],
  ] as const)("stops for good on an end event with %s", async (code, reason) => {
    const s = run([() => body([record("1"), `event: end\ndata: {"code":"${code}"}\n\n`, record("2")])]);
    await vi.waitFor(() => expect(s.ends).toEqual([reason]));
    await new Promise((r) => setTimeout(r, 20));
    expect(s.fetcher).toHaveBeenCalledTimes(1);
    expect(s.seen).toEqual(["1"]);
  });

  it.each([
    ["GROUP_NOT_FOUND", 403, "access"], ["UNAUTHENTICATED", 401, "session"],
  ] as const)("stops for good when reconnecting is refused with %s", async (code, status, reason) => {
    const s = run([() => body([record("1")]), () => refusal(code, status)]);
    await vi.waitFor(() => expect(s.ends).toEqual([reason]));
    await new Promise((r) => setTimeout(r, 20));
    expect(s.fetcher).toHaveBeenCalledTimes(2);
  });

  it("sends nothing after close", async () => {
    const s = run([() => body([], true)]);
    await vi.waitFor(() => expect(s.states).toContain("live"));
    s.close();
    await new Promise((r) => setTimeout(r, 20));
    expect(s.fetcher).toHaveBeenCalledTimes(1);
    expect(s.ends).toEqual([]);
  });
});
