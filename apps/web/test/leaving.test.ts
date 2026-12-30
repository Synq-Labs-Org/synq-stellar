// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { eventPageSchema, eventSchema, type ChatEvent } from "@sync-stellar/schemas";
import { render, screen } from "@testing-library/react";
import { createElement } from "react";
import { api } from "../src/lib/api.ts";
import { Chat } from "../src/views/Chat.tsx";
import { isErased, isNotice, merge } from "../src/lib/leaving.ts";
import { openEventStream } from "../src/lib/stream.ts";
import { chatEvent, GROUP } from "./helpers.ts";

const said = (seq: string): ChatEvent => chatEvent(seq) as ChatEvent;
const erased = (seq: string): ChatEvent => ({ ...said(seq), payload: { text: "Message removed", erased: true } });

let stop = (): void => {};
afterEach(() => { stop(); vi.unstubAllGlobals(); });

describe("an erased message", () => {
  it("replaces the words in place, and nothing else replaces anything", () => {
    const list = [said("1"), said("2")];
    const after = merge(list, erased("1"));
    expect(after.map((e) => e.seq)).toEqual(["1", "2"]);
    expect(isErased(after[0]!)).toBe(true);
    // The words as they were, arriving late, do not come back.
    expect(isErased(merge(after, said("1"))[0]!)).toBe(true);
  });

  it("arrives on an open stream without moving its place", async () => {
    const seen: ChatEvent[] = [];
    const cursors: (string | undefined)[] = [];
    const chunks = [
      `id: 2\ndata: ${JSON.stringify(chatEvent("2"))}\n\n`,
      `event: erased\ndata: ${JSON.stringify(erased("1"))}\n\n`,
      // Something this app has no name for, without an id, is passed over, as an older app passes over "erased".
      `event: unheard-of\ndata: ${JSON.stringify(chatEvent("3"))}\n\n`,
    ];
    const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
      cursors.push((init!.headers as Record<string, string>)["last-event-id"]);
      return new Response(new ReadableStream({
        start(controller) {
          for (const chunk of cursors.length === 1 ? chunks : []) controller.enqueue(new TextEncoder().encode(chunk));
          if (cursors.length === 1) controller.close();
        },
      }), { status: 200 });
    });
    stop = openEventStream(GROUP, { onEvent: (e) => seen.push(e), onState: () => {}, onEnd: () => {} },
      { fetch: fetcher as typeof fetch, minDelayMs: 1, maxDelayMs: 2 });
    await vi.waitFor(() => expect(cursors).toHaveLength(2));
    expect(seen.map((e) => [e.seq, isErased(e)])).toEqual([["2", false], ["1", true]]);
    expect(cursors[1]).toBe("2");
  });
});

describe("the line that says who left", () => {
  it("is of a kind every app already reads", () => {
    const line: ChatEvent = { ...said("4"), actor: "system", payload: { text: "Ravi left.", notice: "LEFT", userId: GROUP } };
    expect(eventSchema.safeParse(line).success).toBe(true);
    expect(isNotice(line)).toBe(true);
    expect(isNotice(said("4"))).toBe(false);
  });
});

describe("an app older than the server", () => {
  const later = { ...said("6"), kind: "SOMETHING_NEW" };
  const answer = (events: unknown[]) => vi.stubGlobal("fetch", vi.fn(async () => Response.json({ events, cursor: "7" })));

  it("leaves out an event of a kind it does not know, keeps the rest, and moves past it", async () => {
    answer([said("5"), later, said("7")]);
    const page = await api("events", { params: { id: GROUP } });
    expect(page.events.map((e) => e.seq)).toEqual(["5", "7"]);
    expect(page.cursor).toBe("7");
    // The server's own contract stays strict.
    expect(eventPageSchema.safeParse({ events: [later], cursor: "7" }).success).toBe(false);
  });

  it("still refuses a page whose known event is wrong", async () => {
    answer([{ ...said("5"), seq: 5 }]);
    await expect(api("listMessages", { params: { id: GROUP } })).rejects.toMatchObject({ code: "UNREACHABLE" });
  });

  it("passes over such an event on the live stream and resumes after it", async () => {
    const seen: string[] = [];
    const cursors: (string | undefined)[] = [];
    const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
      cursors.push((init!.headers as Record<string, string>)["last-event-id"]);
      return new Response(new ReadableStream({
        start(controller) {
          if (cursors.length > 1) return;
          for (const event of [said("5"), later]) controller.enqueue(new TextEncoder().encode(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`));
          controller.close();
        },
      }), { status: 200 });
    });
    stop = openEventStream(GROUP, { onEvent: (e) => seen.push(e.seq), onState: () => {}, onEnd: () => {} },
      { fetch: fetcher as typeof fetch, minDelayMs: 1, maxDelayMs: 2 });
    await vi.waitFor(() => expect(cursors).toHaveLength(2));
    expect(seen).toEqual(["5"]);
    expect(cursors[1]).toBe("6");
  });

  it("shows any line the system wrote as a line of the group's, never as a person's message", () => {
    const line: ChatEvent = { ...said("8"), actor: "system", payload: { text: "Something happened.", notice: "A_LATER_NOTICE" } };
    render(createElement(Chat, { groupId: GROUP, events: [line], names: () => "Former or unknown member", me: "u1", onPosted: () => {} }));
    expect(screen.getByText("Something happened.").closest("li")!.className).toBe("system");
    expect(screen.queryByText("Former or unknown member")).toBeNull();
  });
});
