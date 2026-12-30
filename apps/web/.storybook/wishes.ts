/** Made-up marks and quotes for the stories and tests about "You two differ" and "What I understood", in the server's shapes. */
import type { AssistantMarks, AssistantUnderstood } from "@sync-stellar/schemas";

export const AT = "2026-12-25T10:40:00.000Z";
export const MESSAGE = "00000000-0000-4000-8000-000000000002";
const person = (n: number) => `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;
const NAMES = ["Ada Example", "Ravi Example", "Mei Example"];

export type Card = AssistantMarks["cards"][number];
export const mark = (n: number, bps: number, over: Partial<Card["marks"][number]> = {}): Card["marks"][number] => ({
  who: { id: person(n), name: NAMES[n] ?? `Member ${n + 1}` }, mine: n === 0, bps, revision: 1, words: `keep ${bps / 100}% in cash`, saidAt: AT, movedAt: null, ...over,
});
export const card = (marks: Card["marks"], over: Partial<Card> = {}): Card => ({ coin: "USDC", agreed: false, canFill: false, marks, ...over });
export const marks = (...cards: Card[]): AssistantMarks => ({ on: true, cards });

export const two = card([mark(0, 5000), mark(1, 3000)]);
export const agreed = card([mark(0, 4000, { movedAt: AT, words: "keep 50% in cash" }), mark(1, 4000, { words: "keep 40% in cash" })], { agreed: true, canFill: true });
export const sixteen = card(Array.from({ length: 16 }, (_, i) => mark(i, i * 500)));

export const item = (over: Partial<AssistantUnderstood["items"][number]> = {}): AssistantUnderstood["items"][number] => ({
  messageId: MESSAGE, who: { id: person(0), name: "Ada Example" }, mine: true, words: "I hope to travel in August.", at: AT, topic: "GOAL",
  rememberable: true, remembered: false, ...over,
});
export const items = [
  item(),
  item({ who: { id: person(1), name: "Ravi Example" }, mine: false, words: "keep 30% in cash", rememberable: false }),
  item({ words: "keep 50% in cash", rememberable: false }),
  item({ words: "I would love a slow holiday.", remembered: true }),
];
