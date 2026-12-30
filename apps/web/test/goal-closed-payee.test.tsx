// @vitest-environment jsdom
/** Once the member a goal pays has closed their account, nothing is offered that would give to it. */
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { PAYEE_CLOSED } from "../src/lib/goals.ts";
import { GoalView } from "../src/views/goals/GoalPage.tsx";
import { goal, NOW, question } from "../src/views/goals/story-data.ts";

afterEach(cleanup);
const open = (made: ReturnType<typeof goal>) => render(<GoalView goal={made} names={() => "Bob"} me={made.members[0]!.personId!} asset={null} now={NOW} onChanged={vi.fn()} />);

it("offers no way to give, says why, and keeps the way to take one's own back", () => {
  const made = goal();
  open(made);
  expect(screen.getByRole("button", { name: "Give" })).toBeTruthy();
  cleanup();
  open({ ...made, payeeClosed: true });
  expect(screen.queryByRole("button", { name: "Give" })).toBeNull();
  expect(screen.getByText(PAYEE_CLOSED)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Take back" })).toBeTruthy();
});

it("asks nobody to pay it from the vault", () => {
  open({ ...question([0, 0, 0, 0]), payeeClosed: true });
  expect(screen.queryByRole("button", { name: "Say yes" })).toBeNull();
  expect(screen.getByText(PAYEE_CLOSED)).toBeTruthy();
});
