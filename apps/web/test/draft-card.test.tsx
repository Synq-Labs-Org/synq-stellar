// @vitest-environment jsdom
/** LOCAL_UNIT. The card of a form filled by asking: what it shows, and the only thing it can do, which is open a page. */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeCard, showAnswer, type CardDraft } from "../../../packages/assistant/src/check/index.ts";
import { LIMITS, type Card, type TurnSalt } from "../../../packages/assistant/src/shapes/index.ts";
import { readAnswer } from "../src/lib/assistant.ts";
import { DRAFT_MINUTES } from "../src/lib/draft.ts";
import { Answer } from "../src/views/assistant/Answer.tsx";
import { GROUP } from "./helpers.ts";

const NOW = new Date("2026-12-26T12:00:00.000Z");
const OPEN = "0d0f0000-1111-4111-8111-000000000001";
type Body = Extract<CardDraft, { type: "DRAFT" }>["body"];

const TITLE = { RULES: "Rules from your chat", PAYMENT: "A payment for you to check", REQUEST: "A request for you to check", DEPOSIT: "Adding money for you to check", SWAP: "Swapping" } as const;
/** An answer as the server shows it, holding one card made the way the server makes it. */
function answered(body: Partial<Body> = {}, at = NOW.toISOString()) {
  const full: Body = {
    what: "PAYMENT", open: OPEN, only: "Only Ada can open this", read: null, notes: ["Nothing has been sent or created. You check the form and sign it yourself."],
    rows: [{ label: "To", now: null, next: "@ravi", said: ["you wrote “@ravi”"] }, { label: "Amount", now: null, next: "12 USDC", said: ["you wrote “12”"] }],
    ...body,
  };
  const card = makeCard({ type: "DRAFT", net: "Test money", title: TITLE[full.what], source: { words: "Your question", at, oneSource: true }, body: full } as CardDraft, "bcdfghjk" as TurnSalt, 0) as Card;
  return showAnswer(
    { answer: { outcome: "ANSWER", ask: "NOTHING", blocks: [], unknown: [], buttons: [] }, now: at, catchUp: null, searched: [], reason: null },
    { facts: new Map(), personName: () => undefined, message: () => undefined, passage: () => undefined, wishOwnerName: () => undefined, draft: () => undefined, messagesRead: 0, cards: new Map([[card.fingerprint, card]]) },
  )!;
}
const show = (body: Partial<Body> = {}, mine = true, at?: string) =>
  render(<Answer answer={readAnswer(answered(body, at))!} groupId={GROUP} mine={mine} onShowMessage={() => {}} />);
const link = () => screen.queryByRole("link", { name: "Open the form" });
const text = () => document.body.textContent!;

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("the card of a form filled by asking", () => {
  it("is read by the page and kept as a card, not turned into plain lines", () => {
    const answer = readAnswer(answered());
    expect(answer).not.toBeNull();
    expect(answer!.blocks.map((b) => b.kind)).toEqual(["DRAFT"]);
  });

  it("shows the title, test money, each row with the words beside it, the notes and who can open it", () => {
    show();
    expect(screen.getByRole("region", { name: TITLE.PAYMENT })).toBeTruthy();
    for (const words of ["Test money", "@ravi", "you wrote “@ravi”", "12 USDC", "Only Ada can open this", "Nothing has been sent or created.", "Sync doesn't give advice.", "Gone in 15 minutes."]) {
      expect(text(), words).toContain(words);
    }
  });

  it("shows now and next where a rule would change, and the words where a field stays empty", () => {
    show({
      what: "RULES", only: null, read: "Read 3 messages since 24 Dec.", rows: [
        { label: "Cash kept (USDC)", now: "40%", next: "30%", said: ["You, 24 Dec: “keep 30% in cash”"] },
        { label: "In a day (USDC)", now: null, next: null, said: ["Ravi Example, 24 Dec: “50 USDC a day?”", "Different figures were written. Nothing was chosen for you."] },
      ],
    });
    expect(document.querySelector("dd s")!.textContent).toBe("40%");
    expect(document.querySelector("dd b")!.textContent).toBe("30%");
    expect(text()).toContain("Stays as it is");
    expect(text()).toContain("Different figures were written. Nothing was chosen for you.");
    expect(text()).toContain("Read 3 messages since 24 Dec.");
    expect(text()).toContain("Only you can open this");
  });

  it.each([
    ["RULES", `#/g/${GROUP}/mandate?draft=${OPEN}`], ["DEPOSIT", `#/g/${GROUP}/funding?draft=${OPEN}`],
    ["PAYMENT", `#/wallet/send?draft=${OPEN}`], ["REQUEST", `#/wallet/ask?draft=${OPEN}`],
  ] as const)("opens the %s form with only the reference in the address", (what, href) => {
    show({ what });
    expect(link()!.getAttribute("href")).toBe(href);
    // The one thing to press is that link: nothing signs, sends or approves.
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });

  it("has nothing to press where there is nothing to open", () => {
    show({ what: "SWAP", open: null, only: null, rows: [], notes: ["Swapping is not available in this test version of Sync."] });
    expect(link()).toBeNull();
    expect(screen.queryAllByRole("link")).toEqual([]);
    expect(text()).not.toContain("Gone in");
  });

  it("gives no button to anybody but the person who asked", () => {
    show({}, false);
    expect(link()).toBeNull();
    expect(text()).toContain("Only Ada can open this");
  });

  it("says who can open it to another member also where the card names nobody", () => {
    show({ what: "RULES", only: null }, false);
    expect(link()).toBeNull();
    expect(text()).toContain("Only the person who asked can open this");
  });

  it("has no button once the time has run out", () => {
    show({}, true, new Date(NOW.getTime() - 16 * 60_000).toISOString());
    expect(link()).toBeNull();
    expect(text()).toContain("This draft has ended. Ask again.");
  });

  it("folds a long quote away and shows it whole when opened", () => {
    const long = `You, 24 Dec: “${"we said keep thirty in cash because of the trip and the flights and ".repeat(2)}keep 30% in cash”`;
    show({ what: "RULES", only: null, rows: [{ label: "Cash kept (USDC)", now: "40%", next: "30%", said: [long] }] });
    const details = document.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")!.textContent!.length).toBeLessThan(90);
    expect(details.textContent).toContain(long);
  });

  it("shows words as text on one line, with nothing that could reorder them", () => {
    // Marks the card's own shape lets through; the server takes them out too.
    show({ rows: [{ label: "To", now: null, next: "@ravi", said: ["you wrote “<b>@ravi</b>\u200f \u200e12\u061c”"] }] });
    expect(document.querySelector("dd b")!.textContent).toBe("@ravi");
    expect(document.querySelectorAll("b")).toHaveLength(1);
    expect(text()).toContain("you wrote “<b>@ravi</b> 12”");
    for (const mark of ["\u200f", "\u200e", "\u061c"]) expect(text()).not.toContain(mark);
  });

  it("knows how long a draft lasts, as the server does", () => {
    expect(DRAFT_MINUTES).toBe(LIMITS.draftMinutes);
  });
});
