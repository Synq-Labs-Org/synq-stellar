// @vitest-environment jsdom
/** A goal opened after leaving its group: the others' names cannot be read, and they are not called former. */
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { GoalPage } from "../src/views/goals/GoalPage.tsx";
import { goal } from "../src/views/goals/story-data.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

it("calls the other people members, not former members", async () => {
  const made = goal();
  vi.stubGlobal("fetch", (url: string) => String(url).endsWith(`/v1/goals/${made.id}`)
    ? json(200, made) : json(403, { error: { code: "GROUP_NOT_FOUND", requestId: "r" } }));
  render(<GoalPage goalId={made.id} me={made.members[0]!.personId!} />);
  expect((await screen.findAllByText("Member")).length).toBeGreaterThan(0);
  expect(screen.queryByText("Former")).toBeNull();
});
