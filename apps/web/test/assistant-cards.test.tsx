// @vitest-environment jsdom
/** LOCAL_UNIT. The page's copy of the cards: the same answers pass as on the server, and no card is ever hidden. */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { coin, lookBack, mood, options, unknownCoin } from "../../../packages/assistant/test/cards-kit.ts";
import { makeCard, showAnswer, type CardDraft } from "../../../packages/assistant/src/check/index.ts";
import { shownAnswerSchema as theirs, TEST_LINE, type Card, type TurnSalt } from "../../../packages/assistant/src/shapes/index.ts";
import { readAnswer, shownAnswerSchema as ours } from "../src/lib/assistant.ts";
import { Answer } from "../src/views/assistant/Answer.tsx";

const base = { outcome: "ANSWER", ask: "NOTHING", reason: null, blocks: [], unknown: [], buttons: [], searched: [], catchUp: null, closing: null };
const made = (card: Card) => {
  const { type, net, title, body, source } = card;
  return makeCard(structuredClone({ type, net, title, body, source }) as CardDraft, "bcdfghjk" as TurnSalt, 0);
};
const shown = (...cards: Card[]) => showAnswer(
  { answer: { outcome: "ANSWER", ask: "NOTHING", blocks: [], unknown: [], buttons: [] }, now: "2026-12-26T12:00:00Z", catchUp: null, searched: [], reason: null },
  { facts: new Map(), personName: () => undefined, message: () => undefined, passage: () => undefined, wishOwnerName: () => undefined, draft: () => undefined, messagesRead: 0, cards: new Map(cards.map((c) => [c.fingerprint, c])) },
)!;

const withOptions = () => {
  const card = options() as Extract<Card, { type: "OPTIONS" }>;
  card.body.reason = "The lending pool pays nothing right now.";
  card.body.notes = ["Counted from the day the rules are signed, on what the group holds now."];
  card.body.options[3]!.changes = ["Keep at least 5% of the USDC as cash."];
  return made(card);
};
const coinCard = () => {
  const card = coin() as Extract<Card, { type: "COIN" }>;
  card.body.more = ["Supply: not known"];
  return made(card);
};

/** Every sentence of a card. Its figures for a picture and the short lines beside them say the same again. */
function words(value: unknown, key = ""): string[] {
  if (["kind", "coin", "basis", "what", "checkedOn", "share", "rules", "figures", "graph", "short"].includes(key)) return [];
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([k, v]) => words(v, Array.isArray(value) ? key : k));
}

describe("the page's copy of the cards", () => {
  const all: [string, unknown][] = [
    ["options", shown(withOptions())], ["a look back", shown(made(lookBack()))], ["a coin", shown(coinCard())], ["an unknown coin", shown(made(unknownCoin(`C${"A".repeat(55)}`)))],
    ["the mood", shown(made(mood()))], ["test and real", shown(withOptions(), coinCard())],
  ];
  it.each(all)("reads %s as the server's schema does", (_name, value) => {
    expect(theirs.safeParse(value).success).toBe(true);
    expect(ours.parse(value)).toEqual(theirs.parse(value));
  });
  const good = () => shown(withOptions(), coinCard());
  const change = (to: (answer: ReturnType<typeof good>) => void) => { const a = structuredClone(good()); to(a); return a; };
  it.each([
    ["an unknown field in a card", change((a) => { (a.cards![0] as unknown as Record<string, unknown>).html = "<b>x</b>"; })],
    ["a card without its worst case", change((a) => { delete (a.cards![0] as unknown as { body: { worst?: string } }).body.worst; })],
    ["an option without its worst case", change((a) => { delete (a.cards![0] as unknown as { body: { options: { worst?: string }[] } }).body.options[0]!.worst; })],
    ["a card of a type nobody knows", change((a) => { (a.cards![0] as unknown as { type: string }).type = "CHART"; })],
    ["a title of the server's not on the list", change((a) => { (a.cards![0] as unknown as { title: string }).title = "Buy now"; })],
    ["test and real with no line between them", change((a) => { a.cards!.splice(1, 1); })],
    ["a hidden character", change((a) => { (a.cards![0] as unknown as { body: { worst: string } }).body.worst = "a\u202eb"; })],
    ["the mood beside options", { ...base, cards: [made(options()), { type: "TEST_LINE", words: TEST_LINE }, made(mood())] }],
    ["more cards than a turn can make", { ...base, cards: Array.from({ length: 7 }, () => made(coin())) }],
  ])("refuses %s as the server's schema does", (_name, value) => {
    expect(theirs.safeParse(value).success).toBe(false);
    expect(ours.safeParse(value).success).toBe(false);
    expect(readAnswer(value)).toBeNull();
  });

  /** All that stands on the page, that behind "More" too, with each piece of text by itself. */
  const drawn = (value: unknown): string => {
    const page = document.createElement("div");
    page.innerHTML = renderToStaticMarkup(<Answer answer={readAnswer(value)!} groupId="g" onShowMessage={() => {}} />);
    return page.textContent;
  };
  it.each(all)("shows every sentence of %s, its own first and last line, and no card twice", (_name, value) => {
    const page = drawn(value);
    for (const card of readAnswer(value)!.cards!) {
      if (card.type === "TEST_LINE") { expect(page).toContain(TEST_LINE); continue; }
      for (const said of [card.net, ...words(card.body), card.source.words, card.closing]) expect(page, said).toContain(said);
    }
  });
  it("says who asked, when the coin's powers were checked and where one source stood alone", () => {
    expect(drawn(shown(withOptions()))).toMatch(/Ada asked for this one.*5%/);
    expect(drawn(shown(coinCard()))).toContain("26 December 2026");
    const alone = lookBack() as Extract<Card, { type: "LOOK_BACK" }>;
    alone.source.oneSource = true;
    expect(drawn(shown(made(alone)))).toContain("one source");
  });
  it("gives a day's figure its day and no hour, and a reading its time", () => {
    const at = (card: Card, when: string) => { card.source.at = when; return drawn(shown(made(card))); };
    expect(at(lookBack() as Card, "2026-12-24T00:00:00.000Z")).toMatch(/24 December 2026(?!,? ?\d\d:)/);
    expect(at(mood() as Card, "2026-12-24T00:00:00.000Z")).toMatch(/24 December 2026(?!,? ?\d\d:)/);
    expect(at(coin() as Card, "2026-12-24T10:20:00.000Z")).toMatch(/\d\d:\d\d/);
  });
  it("lets only the last orb of the newest answer move", () => {
    const page = (live: boolean) => {
      const host = document.createElement("div");
      host.innerHTML = renderToStaticMarkup(<Answer answer={readAnswer(shown(withOptions(), coinCard()))!} groupId="g" live={live} onShowMessage={() => {}} />);
      return [...host.querySelectorAll("section")].map((card) => card.querySelectorAll(".orb-live").length);
    };
    expect(page(false)).toEqual([0, 0]);
    expect(page(true)).toEqual([0, 1]);
  });
  it("changes nothing in an answer without cards", () => {
    expect(readAnswer(base)).toEqual(ours.parse(base));
  });
});
