// @vitest-environment jsdom
/** A mistyped address is said while it is typed, once it is long enough or the field is left, and not before. */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { examplePrivate, exampleOn, exampleWith } from "../src/lib/private/examples.ts";
import { TakeOut } from "../src/views/private/moves/TakeOut.tsx";

const GOOD = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";
const TYPO = `${GOOD.slice(0, -1)}A`;

beforeEach(() => vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const field = () => {
  render(<TakeOut wallet={examplePrivate(exampleOn)} />);
  fireEvent.click(screen.getByRole("button", { name: /To.*Change/ }));
  return screen.getByRole("textbox", { name: "To" });
};
const type = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });

describe("a mistyped address", () => {
  it("says nothing while it is being written, and says a short one once the field is left", () => {
    const input = field();
    type(input, GOOD.slice(0, 20));
    expect(screen.queryByText(/That address/)).toBeNull();
    fireEvent.blur(input);
    expect(screen.getByText("That address isn't complete.")).toBeTruthy();
  });

  it("catches a whole one with a wrong letter before any press, and takes a right one", () => {
    const input = field();
    type(input, TYPO);
    expect(screen.getByText("That address has a mistake in it.")).toBeTruthy();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    type(input, GOOD);
    expect(screen.queryByText(/That address/)).toBeNull();
    expect(input.getAttribute("aria-invalid")).toBeNull();
  });
});

describe("the form and what follows it", () => {
  it("goes from the form to a take-out under way, to done, and back, without breaking", () => {
    const view = render(<TakeOut wallet={examplePrivate(exampleOn)} />);
    view.rerender(<TakeOut wallet={examplePrivate(exampleWith("takeOut", "DONE"))} />);
    expect(screen.getByText("Taken out")).toBeTruthy();
    view.rerender(<TakeOut wallet={examplePrivate(exampleOn)} />);
    expect(screen.getByRole("button", { name: /To.*Change/ })).toBeTruthy();
  });
});
