/**
 * Cards are made whole here: the reference of the turn, the closing line and a fingerprint of what is shown. Code puts
 * them in order and sets the line between test money and the real market. No word of the model takes part.
 */
import { createHash } from "node:crypto";
import {
  CARD_NETS, CARD_TYPES, cardSchema, CLOSING_LINES, makeRef, TEST_LINE, type Card, type ShownCard, type TurnSalt,
} from "../shapes/index.ts";

/** A card as the code that works out its figures hands it over. Every field of its shape is required. */
export type CardDraft = Card extends infer C ? C extends Card ? Omit<C, "ref" | "closing" | "fingerprint"> : never : never;

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(",")}}`;
}

/** Of everything shown; the reference is only this turn's name for it. */
export function fingerprintOf({ type, net, title, body, source, closing }: Card): string {
  return createHash("sha256").update(stable({ type, net, title, body, source, closing })).digest("hex");
}

/** Throws for a card that lacks anything its shape asks for. */
export function makeCard(draft: CardDraft, salt: TurnSalt, index: number): Card {
  const whole = { ...draft, ref: makeRef("CARD", salt, index), closing: CLOSING_LINES.NO_ADVICE, fingerprint: "0".repeat(64) } as Card;
  const card = cardSchema.parse(whole);
  return { ...card, fingerprint: fingerprintOf(card) };
}

/** Whether a card is still exactly what was made. */
export const isAsMade = (card: Card): boolean => cardSchema.safeParse(card).success && fingerprintOf(card) === card.fingerprint;

const rank = (card: Card): string => `${CARD_TYPES.indexOf(card.type)}|${card.net === CARD_NETS.TEST ? 0 : 1}|${card.title}|${card.fingerprint}`;

/**
 * Every card once, in code's order: options, look back, coin, mood; test money before the real market. `testFigures`
 * says that the answer holds a figure of test money outside its cards.
 */
export function cardsInOrder(cards: readonly Card[], testFigures: boolean): ShownCard[] {
  const once = [...new Map(cards.map((card) => [card.fingerprint, card])).values()].sort((a, b) => (rank(a) < rank(b) ? -1 : 1));
  const real = once.findIndex((card) => card.net === CARD_NETS.MAIN);
  if (real === -1 || !(testFigures || real > 0)) return once;
  // By type first, so that a real look back never stands before a test one; the line goes before the first real card.
  return [...once.slice(0, real), { type: "TEST_LINE", words: TEST_LINE }, ...once.slice(real)];
}
