/**
 * The base pack: what code always fetches for one question, cleaned and cut to size. It is handed to Claude as the
 * result of a `context` call that code writes, so every word of a person stands in a JSON field named as untrusted.
 * The caller gives only what this asker may see in this place; this code chooses nothing about rights.
 */
import {
  CATCH_UP_READ, forModel, LIMITS, newTurnSalt, type Coin, type Message, type PersonRef, type ReasonCode, type TurnKind, type TurnSalt, type WishTopic,
} from "../shapes/index.ts";
import { createCleaner, cutText } from "../clean/index.ts";
import { askerFacts } from "./asker.ts";
import { createTurnNames, type TurnNames } from "./names.ts";

export const PACK_LIMITS = {
  messages: 12, messageBytes: 8_000, wishBytes: 6_000, talkTurns: 6, talkBytes: 6_000,
  /** About 5,200 tokens. */
  totalBytes: 20_800,
  catchUpBytes: 80_000,
  messageLetters: 4_000,
} as const;

export type TalkPart = { readonly kind: "TEXT"; readonly text: string } | { readonly kind: "PERSON"; readonly userId: string } | { readonly kind: "FIGURE" };
export interface PackInput {
  readonly salt?: TurnSalt;
  readonly now: string;
  readonly kind: Exclude<TurnKind, "UNDERSTAND">;
  /** False only for a private question that is about no group: then no messages are taken. */
  readonly aboutGroup: boolean;
  readonly askerId: string;
  readonly question: string;
  /** Current members in joining order, the asker among them. Usernames without "@". No display names. */
  readonly members: readonly { readonly userId: string; readonly username: string; readonly reads: boolean }[];
  /** Oldest first. */
  readonly messages: readonly { readonly id: string; readonly authorId: string; readonly at: string; readonly text: string }[];
  readonly mayNotRead: { readonly members: number; readonly messages: number };
  /** Most useful first. */
  readonly wishes: readonly { readonly id: string; readonly ownerId: string; readonly topic: WishTopic; readonly words: string }[];
  /** Earlier turns of this place whose sources are all still readable, oldest first. Never a display name. */
  readonly talk: readonly { readonly askerId: string; readonly at: string; readonly question: string; readonly answer: readonly TalkPart[] }[];
  readonly assets: Partial<Record<Coin, string>>;
  /** Whether a request beginning with this list is small enough. Without it only the byte limits above count. */
  readonly fits?: ((messages: readonly Message[]) => boolean) | undefined;
}

export interface Pack {
  readonly kind: PackInput["kind"];
  /** The asker's words, cleaned. */
  readonly question: string;
  /** The content of the `context` tool result. */
  readonly context: string;
  /** How many chat messages are in it: the newest ones. */
  readonly messages: number;
  readonly names: TurnNames;
  /** The turn's own cleaner. Every later word of a person, from a tool too, goes through it. */
  readonly clean: (text: string) => string;
}
export type Packed = { readonly ok: true; readonly pack: Pack } | { readonly ok: false; readonly code: ReasonCode };

const size = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length + 1;

/** The newest items that fit, keeping their order. It stops at the first that does not, so nothing is skipped over. */
function newest<T>(items: readonly T[], count: number, bytes: number, weigh: (item: T) => number): T[] {
  let used = 0;
  let from = items.length;
  while (from > 0 && items.length - from < count && used + weigh(items[from - 1]!) <= bytes) used += weigh(items[--from]!);
  return items.slice(from);
}

export function buildPack(input: PackInput): Packed {
  if (input.question.length > LIMITS.questionLetters) return { ok: false, code: "QUESTION_TOO_LONG" };
  const names = createTurnNames(input.salt ?? newTurnSalt());
  const members = new Map<string, PersonRef>(input.members.map((m) => [m.username, names.person(m.userId)]));
  const clean = createCleaner(members);
  const question = clean(input.question).trim();
  if (question === "") return { ok: false, code: "NOT_TAKEN" };

  const catchUp = input.kind === "CATCH_UP";
  const group = input.kind !== "PRIVATE" || input.aboutGroup;
  const facts = catchUp ? [] : askerFacts(input.question, names, input.now, input.assets).map((f) => forModel(f, input.now));

  // Sizes are measured with a name as long as the longest one of this turn can be.
  const widest = `x_${names.salt}_xxxx`;
  const allMessages = (group ? input.messages : []).map((m) => {
    const { text, cut } = cutText(clean(m.text), catchUp ? CATCH_UP_READ.lettersPerMessage : PACK_LIMITS.messageLetters);
    return { id: m.id, authorId: m.authorId, row: { ref: widest, who: names.person(m.authorId), at: m.at, cut, untrustedText: text } };
  });
  const allWishes = input.wishes.map((w) => ({ id: w.id, ownerId: w.ownerId, row: { ref: widest, who: names.person(w.ownerId), topic: w.topic, untrustedText: cutText(clean(w.words), PACK_LIMITS.messageLetters).text } }));
  const allTalk = (catchUp ? [] : input.talk).map((t) => ({
    who: names.person(t.askerId), at: t.at,
    untrustedQuestion: cutText(clean(t.question), 1_000).text,
    untrustedAnswer: cutText(t.answer.map((p) => (p.kind === "PERSON" ? `{{${names.person(p.userId)}}}` : p.kind === "FIGURE" ? "[a figure]" : clean(p.text))).join(""), 1_000).text,
  }));

  let messages = catchUp
    ? newest(allMessages, CATCH_UP_READ.messages, PACK_LIMITS.catchUpBytes, (m) => size(m.row))
    : newest(allMessages, PACK_LIMITS.messages, PACK_LIMITS.messageBytes, (m) => size(m.row));
  let talk = newest(allTalk, PACK_LIMITS.talkTurns, PACK_LIMITS.talkBytes, size);
  let wishes = newest([...allWishes].reverse(), Number.MAX_SAFE_INTEGER, PACK_LIMITS.wishBytes, (w) => size(w.row)).reverse();

  // Claude is told only of members whose words it may read, and of the asker. The others are counted, never listed.
  const present = group ? input.members.filter((m) => m.reads || m.userId === input.askerId).map((m) => names.person(m.userId)) : [names.person(input.askerId)];
  const content = () => ({
    ok: true,
    place: { kind: input.kind, aboutGroup: group, asker: names.person(input.askerId), members: present, mayNotRead: group ? input.mayNotRead : { members: 0, messages: 0 } },
    facts, messages: messages.map((m) => m.row), passages: [], people: [], draft: null,
    wishes: wishes.map((w) => w.row), talk,
    more: messages.length < allMessages.length,
    leftOut: { messages: allMessages.length - messages.length, talk: allTalk.length - talk.length, wishes: allWishes.length - wishes.length, why: "SIZE" },
  });
  // Over the whole size, the oldest messages go first, then the oldest talk, then the last wishes.
  const limit = catchUp ? PACK_LIMITS.catchUpBytes : PACK_LIMITS.totalBytes;
  const tooBig = (): boolean => {
    const context = JSON.stringify(content());
    return size(content()) > limit || (input.fits !== undefined && !input.fits(opening(question, context)));
  };
  while (tooBig()) {
    if (messages.length > 0) messages = messages.slice(1);
    else if (talk.length > 0) talk = talk.slice(1);
    else if (wishes.length > 0) wishes = wishes.slice(0, -1);
    else return { ok: false, code: "CONTEXT_FAILED" };
  }

  for (const m of messages) m.row.ref = names.message(m.id, m.authorId);
  for (const w of wishes) w.row.ref = names.wish(w.id, w.ownerId);
  return { ok: true, pack: { kind: input.kind, question, context: JSON.stringify(content()), messages: messages.length, names, clean } };
}

export const CONTEXT_CALL_ID = "toolu_context";
/** The list of messages a turn begins with. */
export const openingMessages = (pack: Pack): Message[] => opening(pack.question, pack.context);
function opening(question: string, context: string): Message[] {
  return [
    { role: "user", content: [{ type: "text", text: question }] },
    { role: "assistant", content: [{ type: "tool_use", id: CONTEXT_CALL_ID, name: "context", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: CONTEXT_CALL_ID, content: context }] },
  ];
}
