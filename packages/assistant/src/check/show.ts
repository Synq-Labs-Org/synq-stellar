/** Puts the values into a checked answer. Every figure, name and quote is written here, never by the model. */
import {
  LINES, matchingLooks, printAmount, printFact, printTime, shownAnswerSchema, shownFactSource, SLOT_PATTERN,
  type Answer, type Card, type CatchUpAnswer, type DraftView, type Fact, type Line, type LookRecord, type ReasonCode, type ShownAnswer,
} from "../shapes/index.ts";
import { ENTRIES } from "../knowledge/index.ts";
import { stripUnseen } from "../clean/index.ts";
import { cardsInOrder, isAsMade } from "./cards.ts";
import { cutQuote } from "./quote.ts";

/** What code knows about the names of this turn, read again by the API at the moment of showing. */
export interface ShowLookup {
  readonly facts: ReadonlyMap<string, Fact>;
  personName(ref: string): string | undefined;
  message(ref: string): { readonly messageId: string; readonly name: string; readonly at: string; readonly text: string } | undefined;
  passage(ref: string): { readonly title: string; readonly text: string } | undefined;
  wishOwnerName(ref: string): string | undefined;
  draft(ref: string): DraftView | undefined;
  /** How many messages were read in this turn. */
  readonly messagesRead: number;
  /** The group this turn belongs to, or null. */
  readonly groupId?: string | null | undefined;
  /** Look-ups actually run by our code in this turn. */
  readonly looks?: readonly LookRecord[] | undefined;
  /** Every card made in this turn, by its reference. All of them are shown. */
  readonly cards?: ReadonlyMap<string, Card> | undefined;
}
export interface ShowInput {
  readonly answer: Answer | CatchUpAnswer;
  readonly now: string;
  readonly catchUp: ShownAnswer["catchUp"];
  readonly searched: readonly string[];
  readonly reason: ReasonCode | null;
  /** Asked "should we" or "is it safe": the answer closes with the fixed line. */
  readonly closing?: ShownAnswer["closing"];
}

/** A display name is another person's text: one visible line of at most sixty characters. */
function shownName(name: string | undefined): string {
  const flat = [...stripUnseen(name ?? "").replace(/\s+/g, " ").trim()];
  let out = "";
  for (const c of flat) { if (out.length + c.length > 60) break; out += c; }
  return out || "a member";
}

class Missing extends Error {}
const need = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Missing();
  return value;
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const recordDay = (at: string): string => {
  const date = new Date(at);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
};
const KIND_WORD: Partial<Record<Fact["label"], readonly [string, string]>> = {
  PAYMENT: ["payment", "to"],
  DEPOSIT: ["deposit", "for"],
  WITHDRAWAL: ["withdrawal", "for"],
  AGENT_MOVE: ["agent move", "for"],
  REQUEST_AMOUNT: ["request", "with"],
  INVOICE_AMOUNT: ["invoice", "with"],
};
const WHEN_TAIL: Record<string, string> = {
  WAS_NOT_DONE: "was not done.",
  NOT_CONFIRMED_DO_NOT_RESEND: "is not confirmed yet, so do not send it again.",
  WAITS_FOR_SIGNATURE: "is not finished: it still waits for a signature.",
  SIGNED_NOT_SENT: "was signed and has not been sent.",
  REQUEST_NOT_READ_AS_PAID: "does not read as paid.",
  INVOICE_NOT_READ_AS_PAID: "does not read as paid.",
};

/** The stored and displayed answer, or null when something it names is no longer there: then nothing is shown. */
export function showAnswer(input: ShowInput, look: ShowLookup): ShownAnswer | null {
  const { answer, now } = input;
  const print = (ref: string): string => {
    const fact = need(look.facts.get(ref));
    return printFact(fact, now, fact.person === null ? "" : shownName(look.personName(fact.person)));
  };
  const parts = (text: string) =>
    // Splitting by a pattern with one group gives text and ref in turn.
    text.split(SLOT_PATTERN).flatMap((piece, i): unknown[] => {
      if (i % 2 === 0) return piece === "" ? [] : [{ kind: "TEXT", text: piece }];
      return piece.startsWith("m_")
        ? [{ kind: "PERSON", person: piece, name: shownName(need(look.personName(piece))) }]
        : [{ kind: "FACT", fact: piece, printed: print(piece) }];
    });
  const source = (ref: string): unknown => {
    if (ref.startsWith("f_")) {
      const fact = need(look.facts.get(ref));
      return shownFactSource(fact, now, fact.person === null ? "" : shownName(look.personName(fact.person)));
    }
    if (ref.startsWith("w_")) return { kind: "WISH", name: shownName(need(look.wishOwnerName(ref))) };
    if (ref.startsWith("h_")) return { kind: "HELP", title: need(look.passage(ref)).title };
    const m = need(look.message(ref));
    return { kind: "MESSAGE", messageId: m.messageId, name: shownName(m.name), at: m.at };
  };
  /** "Nothing seen" says how much the matching look-ups read and when; record lines name the exact record. */
  const lineText = (name: string, line: Line, refs: readonly string[]): string => {
    if (line.absent !== undefined) {
      const matched = matchingLooks(line, { groupId: look.groupId, now, looks: look.looks });
      if (matched === null) throw new Missing();
      const records = matched.reduce((sum, entry) => sum + entry.count, 0);
      const messages = matched.reduce((sum, entry) => sum + (entry.messages ?? 0), 0);
      const oldest = matched.map((entry) => entry.readAt).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? now;
      return `${line.text} (records: ${records}, messages: ${messages}, read at ${printTime(oldest, now)}).`;
    }
    if (line.when !== undefined) {
      const fact = need(look.facts.get(refs[0]!));
      if (name === "PROPOSED_IS_NOT_IN_FORCE") {
        return `The proposed rule from ${recordDay(need(fact.readAt ?? undefined))} is not in force.`;
      }
      const tail = WHEN_TAIL[name];
      const [noun, prep] = need(KIND_WORD[fact.label]);
      if (tail === undefined || fact.value?.kind !== "MONEY" || fact.assetId === null || fact.person === null || fact.readAt === null) {
        throw new Missing();
      }
      const who = shownName(need(look.personName(fact.person)));
      return `The ${noun} of ${printAmount(fact.value.atoms, fact.assetId)} ${prep} ${who} on ${recordDay(fact.readAt)} ${tail}`;
    }
    return line.text;
  };
  try {
    const extraButtons: { kind: "SOURCE"; messageId: string }[] = [];
    const blocks = answer.blocks.flatMap((block) => (block.kind === "CARD" ? [] : [block]));
    const unknown = answer.unknown.map(print);
    const cards = [...(look.cards?.values() ?? [])];
    // A card that is not what was made is shown to nobody.
    if (!cards.every(isAsMade)) return null;
    const testFigures = unknown.length > 0 || blocks.some((b) => (b.kind === "SENTENCE" || b.kind === "OURS") && b.refs.some((ref) => ref.startsWith("f_")));
    const shown = shownAnswerSchema.safeParse({
      outcome: answer.outcome,
      ask: answer.ask,
      reason: input.reason,
      ...(cards.length > 0 ? { cards: cardsInOrder(cards, testFigures) } : {}),
      blocks: blocks.map((block) => {
        if (block.kind === "SENTENCE") return { kind: "SENTENCE", parts: parts(block.text), sources: block.refs.map(source) };
        if (block.kind === "HELP") return { kind: "HELP", ...need(look.passage(block.passage)) };
        if (block.kind === "OURS") {
          const line: Line = LINES[block.line];
          const { from } = line;
          return {
            kind: "SENTENCE", parts: [{ kind: "TEXT", text: lineText(block.line, line, block.refs) }],
            sources: block.refs.length > 0 ? block.refs.map(source) : [{ kind: "HELP", title: need(ENTRIES.find((e) => e.id === from)).title }],
          };
        }
        const m = need(look.message(block.message));
        const cut = "start" in block ? cutQuote(m.text, block.start, block.end) : cutQuote(m.text);
        if (!cut.ok && cut.reason === "INVALID") throw new Missing();
        if (!cut.ok) {
          extraButtons.push({ kind: "SOURCE", messageId: m.messageId });
          return { kind: "QUOTE", messageId: m.messageId, name: shownName(m.name), at: m.at, text: "" };
        }
        return { kind: "QUOTE", messageId: m.messageId, name: shownName(m.name), at: m.at, text: cut.text };
      }),
      unknown,
      buttons: (() => {
        const base = answer.buttons.map((b) => {
          if (b.kind === "SOURCE") return { kind: "SOURCE" as const, messageId: need(look.message(b.message)).messageId };
          if (b.kind === "DRAFT") return { kind: "DRAFT" as const, draft: need(look.draft(b.draft)) };
          return { kind: "SCREEN" as const, screen: b.screen };
        });
        for (const extra of extraButtons) {
          if (base.length >= 3) break;
          if (!base.some((b) => b.kind === "SOURCE" && b.messageId === extra.messageId)) base.push(extra);
        }
        return base;
      })(),
      searched: input.searched,
      catchUp: input.catchUp,
      closing: input.closing ?? null,
    });
    return shown.success ? shown.data : null;
  } catch (error) {
    if (error instanceof Missing) return null;
    throw error;
  }
}
