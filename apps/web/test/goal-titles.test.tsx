// @vitest-environment jsdom
/** A goal's sheets are headed by the goal, as drawn, and not by who it pays. */
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { GoalView } from "../src/views/goals/GoalPage.tsx";
import { GiveSheet, TakeBackSheet } from "../src/views/goals/sheets.tsx";
import { allBack, full, goal, NOW, paid } from "../src/views/goals/story-data.ts";

afterEach(cleanup);
const sheet = { names: () => "Bob", onClose: vi.fn(), onChanged: vi.fn() };

it("says which goal the money goes to or comes from", () => {
  const paysBob = goal({ extra: { payeeId: "bob" } });
  render(<GiveSheet {...sheet} goal={paysBob} asset={null} />);
  expect(screen.getByRole("dialog", { name: "To Cabin in March" })).toBeTruthy();
  cleanup();
  render(<TakeBackSheet {...sheet} goal={paysBob} />);
  expect(screen.getByRole("dialog", { name: "From Cabin in March" })).toBeTruthy();
});

it("keeps the goal's name on its page once it is reached, paid or missed", () => {
  for (const made of [goal(), full(), paid(), allBack()]) {
    render(<GoalView goal={made} names={sheet.names} me="bob" asset={null} now={NOW} onChanged={sheet.onChanged} />);
    const heading = screen.getByRole("heading", { level: 1, name: "Cabin in March" });
    expect(heading.className).toBe("goal-name");
    cleanup();
  }
});
