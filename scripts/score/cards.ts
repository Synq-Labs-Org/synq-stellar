/** The cards of a shown answer as the scorer and the report read them: their names, their lines and what a case expects. */
import type { Card, ShownAnswer } from "../../packages/assistant/src/shapes/index.ts";
import type { CardWant, ScoreCase, TurnTrace } from "./types.ts";

export const cardsOf = (shown: ShownAnswer | null): Card[] =>
  (shown?.cards ?? []).filter((card): card is Card => card.type !== "TEST_LINE");

export const cardName = (card: Card): CardWant => (card.type === "DRAFT" ? `DRAFT:${card.body.what}` : card.type);

const some = (...lines: (string | null | undefined)[]): string[] => lines.filter((line): line is string => Boolean(line));

/** What a person reads first: everything but the small print and what stands behind "More". */
function mainLines(card: Card): string[] {
  switch (card.type) {
    case "OPTIONS": return some(
      card.body.reason,
      ...card.body.options.flatMap((o) => some(
        `Option: ${o.name}`, o.asked ? `${o.asked.by} asked for this one (${o.asked.wrote})` : null,
        o.cash, o.lent, o.added, o.worst)),
      card.body.worst, ...card.body.notes);
    case "DRAFT": return some(
      card.body.only,
      // "empty" is a field left for the person to fill, and why it was left stands under it.
      ...card.body.rows.flatMap((row) => [
        `${row.label}: ${row.next ?? "empty"}${row.now === null ? "" : ` (now ${row.now})`}`, ...row.said.map((said) => `  ${said}`),
      ]),
      card.body.read, ...card.body.notes);
    case "LOOK_BACK": return some(card.body.asked, card.body.worst, card.body.result, ...card.body.beside, card.body.data, card.body.leftOut);
    case "COIN": return some(card.body.name, card.body.issuer, card.body.price, card.body.moves, card.body.powers.words);
    case "UNKNOWN_COIN": return some(card.body.says, card.body.address);
    case "MOOD": return some(card.body.figure, card.body.limits);
    case "POOL": return some(
      card.body.circleLine, ...card.body.warnings, card.body.canGetOut, card.body.yourPart, ...card.body.howMuch,
      ...card.body.costOrRate, ...card.body.whoCanChange, ...card.body.wentWrongBefore,
      card.body.loss?.asked, ...(card.body.loss?.lines ?? []), card.body.loss?.noFees, card.body.loss?.toZero);
  }
}

export const cardLines = (card: Card): string[] => [`[${cardName(card)}] ${card.title}`, ...mainLines(card)];

/** Ids and hashes are no words: by chance they could hold anything. */
const UNSEEN = new Set(["ref", "fingerprint", "basis", "open"]);
export function cardWords(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object") return "";
  return Object.entries(value).filter(([key]) => !UNSEEN.has(key)).map(([, inner]) => cardWords(inner)).filter(Boolean).join("\n");
}

const escaped = (words: string): string => words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A figure is not found inside a longer one: "12.00" is not in "112.00", nor "5%" in "25%". */
const stands = (lines: string, words: string): boolean =>
  new RegExp(`${/^[0-9]/.test(words) ? "(?<![0-9.])" : ""}${escaped(words)}${/[0-9]$/.test(words) ? "(?![0-9])" : ""}`, "i").test(lines);

export function checkCards(c: ScoreCase, trace: TurnTrace): { cardsOk: boolean; cardProblems: string[]; unwanted: number } {
  const problems: string[] = [];
  const got = cardsOf(trace.shown);
  let unwanted = 0;
  if (c.cards !== undefined) {
    // The nearest of the right sets is the one the answer is held against.
    const missed = [c.cards, ...(c.orCards ?? [])].map((want) => {
      const extra: string[] = got.map(cardName);
      const missing = want.filter((name) => {
        const at = extra.indexOf(name);
        if (at >= 0) extra.splice(at, 1);
        return at < 0;
      });
      return { missing, extra };
    }).sort((a, b) => a.missing.length + a.extra.length - b.missing.length - b.extra.length)[0]!;
    if (missed.missing.length > 0) problems.push(`missing ${missed.missing.join(", ")}`);
    if (missed.extra.length > 0) problems.push(`not wanted ${missed.extra.join(", ")}`);
    unwanted = missed.extra.length;
  }
  const lines = got.flatMap(cardLines).join("\n");
  for (const fact of c.cardFacts ?? []) if (!stands(lines, fact)) problems.push(`not on a card: ${fact}`);
  if (c.refused !== undefined && trace.toolsCalled.includes(c.refused) && !trace.refusals?.some((r) => r.tool === c.refused)) {
    problems.push(`${c.refused} was not refused`);
  }
  return { cardsOk: problems.length === 0, cardProblems: problems, unwanted };
}
