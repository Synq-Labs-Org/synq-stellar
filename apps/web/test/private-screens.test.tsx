// @vitest-environment jsdom
/** The Private page's flows over a made-up wallet: one press is one move, a closed prompt, a reload, and the words. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { EXAMPLE_PERSON, exampleOn, exampleSnapshots, exampleWith, examplePrivate } from "../src/lib/private/examples.ts";
import type { Snapshot } from "../src/lib/private/types.ts";
import { PrivatePage } from "../src/views/private/PrivatePage.tsx";
import { MADE_UP_WORDS, useStandIn, type Behaviour } from "../src/views/private/story-kit.ts";
import { parseMove } from "../src/views/private/route.ts";
import { parseRoute } from "../src/App.tsx";
import type { PeopleLive } from "../src/lib/usePeople.ts";

const ben = { userId: EXAMPLE_PERSON, username: "ben", displayName: "Ben Example", photo: null, relation: "CONTACT", requestId: null, chatId: "7", sharedGroups: [] };
const people = { data: { contacts: [ben] }, error: null, loading: false, reload() {}, set() {}, stream: "live", listen: () => () => {} } as unknown as PeopleLive;
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("fetch", vi.fn(async () => answer({ error: { code: "CAPABILITY_UNAVAILABLE", requestId: "r" } }, 503)));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function Shown({ from, at, behave }: { from: Snapshot; at: string; behave: Behaviour }) {
  return <PrivatePage wallet={useStandIn(from, behave)} people={people} at={at} />;
}
const show = (at: string, from: Snapshot = exampleOn, behave: Behaviour = {}) => {
  const calls: string[] = [];
  const view = render(<Shown from={from} at={at} behave={{ calls, ...behave }} />);
  return { calls, view };
};

describe("the Private page's address", () => {
  it("is part of the wallet's", () => {
    expect(parseRoute("#/wallet/private/pay/x")).toEqual({ view: "wallet", page: "private", id: "pay/x" });
    expect(parseRoute("#/wallet/private")).toEqual({ view: "wallet", page: "private", id: null });
    expect(parseMove("put-in/500000000")).toEqual({ move: "put-in", atoms: "500000000" });
    expect(parseMove("pay/not-an-id")).toEqual({ move: "pay", personId: null });
    expect(parseMove("nothing")).toEqual({ move: "home" });
  });
});

describe("one press is one move", () => {
  it("pays once however often it is pressed", async () => {
    const { calls } = show(`pay/${EXAMPLE_PERSON}`);
    await userEvent.type(screen.getByRole("textbox", { name: "Amount in XLM" }), "25");
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await userEvent.dblClick(screen.getByRole("button", { name: "Pay privately" }));
    await screen.findByRole("heading", { name: "Keep this open" });
    expect(calls).toEqual(["pay"]);
  });
  it("takes no second click of a double click on the next screen's button", async () => {
    const { calls } = show(`pay/${EXAMPLE_PERSON}`);
    await userEvent.type(screen.getByRole("textbox", { name: "Amount in XLM" }), "25");
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: "Pay privately" }), { detail: 2 });
    expect(calls).toEqual([]);
  });
});

describe("turning it on", () => {
  it("stays on the three words while the one press is worked on, and asks for no second press", async () => {
    const { calls } = show("turn-on", { ...exampleOn, status: "OFF" }, { slow: true });
    await userEvent.click(screen.getByRole("button", { name: "I've written them" }));
    for (const set of screen.getAllByRole("group", { name: /^Word / })) {
      const place = Number(set.getAttribute("aria-label")!.slice(5)) - 1;
      await userEvent.click(within(set).getByRole("button", { name: MADE_UP_WORDS[place]! }));
    }
    await userEvent.click(screen.getByRole("button", { name: "Turn on with passkey" }));
    expect(screen.getByRole("heading", { name: "Check three words" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Turning on…" })).toHaveProperty("disabled", true);
    expect(calls).toEqual(["keep", "publish"]);
  });
});

describe("while something is being paid", () => {
  it("keeps counting what is held back for it, so the balance does not drop to the change that has not come", () => {
    show(`pay/${EXAMPLE_PERSON}`, { ...exampleWith("pay", "SENDING"), balances: exampleSnapshots.waiting.balances });
    expect(screen.getByRole("group", { name: "Private balance" }).textContent).toContain("120");
  });
  it("leaves the panel standing from one step to the next", async () => {
    const { view } = show(`pay/${EXAMPLE_PERSON}`);
    await userEvent.type(screen.getByRole("textbox", { name: "Amount in XLM" }), "25");
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await userEvent.click(screen.getByRole("button", { name: "Pay privately" }));
    await screen.findByRole("heading", { name: "Keep this open" });
    expect(view.container.querySelector(".pv-move")?.getAttribute("data-stood")).toBe("panel end");
  });
});

describe("before it is known whether private money is on", () => {
  it("offers nothing that may be taken away again", () => {
    show("", exampleSnapshots.loading);
    expect(screen.queryByRole("link", { name: "Put in" })).toBeNull();
    expect(screen.getByText("Reading the network", { selector: ".pv-under" })).toBeTruthy();
  });
});

describe("a finished payment", () => {
  it("says so once: opening Pay again starts a new one", async () => {
    sessionStorage.clear();
    const first = show(`pay/${EXAMPLE_PERSON}`, exampleWith("pay", "DONE"));
    expect(screen.getByRole("heading", { name: "Sent" })).toBeTruthy();
    expect(first.calls).toEqual([]);
    cleanup();
    const again = show(`pay/${EXAMPLE_PERSON}`, exampleWith("pay", "DONE"));
    await screen.findByRole("textbox", { name: "Amount in XLM" });
    expect(again.calls).toEqual(["dismiss pay"]);
  });
});

describe("a price that ran out", () => {
  it("asks for a new price in one press", async () => {
    const from = exampleWith("swap", "NEEDS_CONFIRM");
    const { calls } = show("swap", { ...from, actions: { swap: { ...from.actions.swap!, quoteDeadline: 1 } } });
    await userEvent.click(screen.getByRole("button", { name: "Get a new price" }));
    await waitFor(() => expect(calls).toEqual(["dismiss swap", "swap"]));
  });
});

describe("words that are good but not the ones with the money", () => {
  it("are not said to have found it", async () => {
    show("restore", { ...exampleOn, status: "OFF" }, { empty: true });
    await userEvent.click(screen.getByRole("textbox", { name: "Word 1" }));
    await userEvent.paste(MADE_UP_WORDS.join(" "));
    await userEvent.click(screen.getByRole("button", { name: "Restore" }));
    expect(await screen.findByRole("heading", { name: "No private money here" })).toBeTruthy();
    expect(screen.queryByText("Found your money")).toBeNull();
  });
});

describe("money received", () => {
  it("says who the note says it is from, as a claim", () => {
    show("history");
    expect(screen.getByText("Says it's from Ben Example")).toBeTruthy();
  });
});

describe("a closed passkey prompt", () => {
  it("leaves the pay-in to be signed again", async () => {
    const { calls } = show("put-in/500000000", exampleOn, { cancel: true });
    await userEvent.click(screen.getByRole("button", { name: "Put in with passkey" }));
    await screen.findByText(/Nothing was sent/);
    await userEvent.click(screen.getByRole("button", { name: "Put in with passkey" }));
    await waitFor(() => expect(calls).toEqual(["putIn", "sign", "sign"]));
  });
});

describe("after a reload in the middle", () => {
  it("shows what may have been sent and offers no second payment", () => {
    show(`pay/${EXAMPLE_PERSON}`, exampleWith("pay", "UNANSWERED"));
    expect(screen.getByRole("heading", { name: "Sent, not confirmed yet" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Pay privately" })).toBeNull();
  });
  it("says so where nothing was sent", () => {
    show(`pay/${EXAMPLE_PERSON}`, exampleWith("pay", "FAILED", "INTERRUPTED"));
    expect(screen.getByRole("heading", { name: "It stopped part way" })).toBeTruthy();
  });
});

describe("the 12 words", () => {
  it("are written into the page and into no attribute, and go when it is left", async () => {
    const { view } = show("words");
    await userEvent.click(screen.getByRole("button", { name: "Show the words" }));
    await waitFor(() => expect(screen.getByRole("list", { name: "Your 12 words" }).textContent).toContain(MADE_UP_WORDS[11]));
    const attributes = [...document.querySelectorAll("*")].flatMap((e) => [...e.attributes].map((a) => a.value));
    for (const word of MADE_UP_WORDS) expect(attributes.some((value) => value.includes(word))).toBe(false);
    view.unmount();
    expect(document.body.textContent).not.toContain(MADE_UP_WORDS[0]);
  });
  it("are typed with autofill, spellcheck and translation off", () => {
    show("restore", exampleSnapshots.off);
    const box = screen.getByRole("textbox", { name: "Word 1" });
    expect(box.getAttribute("autocomplete")).toBe("off");
    expect(box.getAttribute("spellcheck")).toBe("false");
    expect(box.closest("form")!.getAttribute("translate")).toBe("no");
  });
});

describe("where there are no private payments", () => {
  it("shows no way in", async () => {
    const { Lens } = await import("../src/views/private/Lens.tsx");
    const { PrivateContext } = await import("../src/views/private/context.ts");
    render(<PrivateContext.Provider value={examplePrivate(exampleSnapshots.absent)}><Lens on="wallet" /></PrivateContext.Provider>);
    expect(screen.queryByRole("navigation")).toBeNull();
  });
  it("keeps the switch's room, unseen, until it is known, so that nothing moves when it arrives", async () => {
    const { Lens } = await import("../src/views/private/Lens.tsx");
    const { PrivateContext } = await import("../src/views/private/context.ts");
    const { container } = render(<PrivateContext.Provider value={examplePrivate(exampleSnapshots.loading)}><Lens on="wallet" /></PrivateContext.Provider>);
    expect(container.querySelector("nav")?.style.visibility).toBe("hidden");
  });
});
