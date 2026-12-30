// @vitest-environment jsdom
/** The words are never kept, so a reload makes others, and the screen says so. */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { examplePrivate, exampleSnapshots } from "../src/lib/private/examples.ts";
import { TurnOn } from "../src/views/private/moves/TurnOn.tsx";
import { standIn } from "../src/views/private/story-kit.ts";

const wallet = () => {
  const made = examplePrivate(exampleSnapshots.off);
  return { ...made, client: standIn(() => made.snapshot, () => {}) };
};
const SAID = "These are new words. The earlier ones don't count.";

afterEach(() => { cleanup(); sessionStorage.clear(); });

describe("the 12 words shown again", () => {
  it("says nothing the first time, and that they are new after a reload, keeping no word", async () => {
    render(<TurnOn wallet={wallet()} />);
    await screen.findByRole("list", { name: "Your 12 words" });
    expect(screen.queryByText(SAID)).toBeNull();
    cleanup();
    render(<TurnOn wallet={wallet()} />);
    expect(await screen.findByText(SAID)).toBeTruthy();
    const kept = Object.entries(sessionStorage).concat(Object.entries(localStorage));
    expect(kept).toEqual([["sync-private-words-shown", "1"]]);
  });
});
