/**
 * The check of an answer. Pure, run by the API, outside the process that holds the model. It proves that every source
 * was read in this turn and that the model's own words hold no figure, link or claim of the kinds listed. It does not
 * prove that a sentence is true.
 */
import {
  ANSWER_LIMITS, answerSchemaFor, claudeSchema, isOfTurn, LINES, matchingLooks, parseShape, printFact, SLOT_PATTERN,
  type CheckFailureCode, type CheckResult, type Fact, type Line,
} from "../shapes/index.ts";
import { isHearsay, putInMouth, reportsMember, saidBy, type CheckInput } from "./hearsay.ts";
import { cutQuote } from "./quote.ts";
import { hasUnseen, judgeSentence, mayBeSaid } from "./sentence.ts";

/** A sentence with its values put in may be this long. */
export const SHOWN_LETTERS = 1_200;
const PARTS = 32;
const NAME_LETTERS = 60;

type Failure = Extract<CheckResult, { ok: false }>["failures"][number];

/** Says why a reply does not even have the shape, as far as that can be read safely. */
function shapeFailure(raw: unknown): Failure {
  const blocks: unknown = typeof raw === "object" && raw !== null && "blocks" in raw ? raw.blocks : null;
  if (Array.isArray(blocks)) {
    for (const [block, value] of blocks.slice(0, ANSWER_LIMITS.blocks).entries()) {
      const text: unknown = typeof value === "object" && value !== null && "text" in value ? value.text : null;
      if (typeof text !== "string") continue;
      if (text.length > ANSWER_LIMITS.sentenceLetters) return { code: "TOO_LONG", block };
      if (hasUnseen(text.replace(/[\n\r]/g, ""))) return { code: "HIDDEN_CHARACTER", block };
      if (/[\n\r]/.test(text)) return { code: "NOT_ONE_SENTENCE", block };
    }
  }
  return { code: "SHAPE", block: null };
}

const IN_FLIGHT: readonly string[] = ["UNCONFIRMED", "MAY_STILL_HAPPEN", "OUTCOME_UNKNOWN", "NOT_CONFIRMED", "OPEN", "NOT_SENT", "SIGNATURE"];

/** True when a record has everything needed to name which exact one it is: amount, coin, counterpart and day. */
function identifiable(fact: Fact): boolean {
  return fact.value?.kind === "MONEY" && fact.assetId !== null && fact.person !== null && fact.readAt !== null;
}

/** True when another record read in this turn could be the same action and is done, stale, unknown, or (for WAS_NOT_DONE) still in flight. */
function conflictsWithOther(target: Fact, read: ReadonlyMap<string, Fact>, blockInFlight: boolean): boolean {
  if (target.value?.kind !== "MONEY") return true;
  for (const other of read.values()) {
    if (other.ref === target.ref || other.label !== target.label) continue;
    const samePerson = other.person === null || other.person === target.person;
    // A receipt says its amount in words, which code cannot compare: it may be this very action.
    const sameAmount = other.value?.kind !== "MONEY" || (other.assetId === target.assetId && other.value.atoms === target.value.atoms);
    if (!samePerson || !sameAmount) continue;
    if (other.state === "OK" || other.state === "STALE" || other.value === null) return true;
    if (blockInFlight && other.state === "UNFINISHED" && IN_FLIGHT.includes(other.pending)) return true;
  }
  return false;
}

/** A sentence that is always true. A fact named beside it proves nothing and harms nothing: it is left out, not refused. */
const needsNoFact = (line: Line): boolean => line.when === undefined && line.absent === undefined;

/** A sentence that rests on a state needs an identifiable fact in that state, and no conflicting record read in this turn. */
function fitsLine(line: Line, lineName: string, facts: readonly (Fact | undefined)[], named: readonly Fact[], read: ReadonlyMap<string, Fact>, context: CheckInput): boolean {
  // Absence is said only after matching look-ups ran whole and fresh for this group, and no record read shows the thing.
  if (line.absent !== undefined) {
    const records = [...read.values()].filter((f) => f.source !== "ASKER");
    return facts.length === 0 && matchingLooks(line, context) !== null && !records.some(line.absent);
  }
  if (line.when === undefined) return true;
  const { labels, pending } = line.when;
  const fits = (f: Fact | undefined) => f !== undefined && labels.includes(f.label) &&
    (pending === undefined ? f.state === "OK" : f.state === "UNFINISHED" && pending.includes(f.pending));
  if (facts.length === 0 || !facts.every(fits)) return false;
  if (pending === undefined) return facts.every((f) => f !== undefined && f.value !== null && f.readAt !== null);
  if (facts.length !== 1) return false;
  const target = facts[0]!;
  if (!identifiable(target)) return false;
  if (named.some((f) => labels.includes(f.label) && f.state === "OK")) return false;
  return !conflictsWithOther(target, read, lineName === "WAS_NOT_DONE");
}

type SchemaNode = {
  readonly type?: string;
  readonly const?: unknown;
  readonly enum?: readonly unknown[];
  readonly properties?: Readonly<Record<string, SchemaNode>>;
  readonly items?: SchemaNode;
  readonly anyOf?: readonly SchemaNode[];
};

const ANSWER_SCHEMAS = new Map<CheckInput["kind"], SchemaNode>();
const answerJsonSchema = (kind: CheckInput["kind"]): SchemaNode => {
  let found = ANSWER_SCHEMAS.get(kind);
  if (!found) {
    found = claudeSchema(answerSchemaFor(kind)) as SchemaNode;
    ANSWER_SCHEMAS.set(kind, found);
  }
  return found;
};

const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
  && Object.getPrototypeOf(value) === Object.prototype && !Object.hasOwn(value, "__proto__");

const flatBranches = (node: SchemaNode): readonly SchemaNode[] =>
  Array.isArray(node.anyOf) ? node.anyOf.flatMap(flatBranches) : [node];

/** Brings only enum and const values back to the schema's spelling when exactly one matches apart from capitals. */
function foldEnumCase(node: SchemaNode, value: unknown): unknown {
  if (typeof node.const === "string") {
    return typeof value === "string" && value.toLowerCase() === node.const.toLowerCase() ? node.const : value;
  }
  if (Array.isArray(node.enum)) {
    if (typeof value !== "string") return value;
    const lower = value.toLowerCase();
    const matches = node.enum.filter((entry): entry is string => typeof entry === "string" && entry.toLowerCase() === lower);
    return matches.length === 1 ? matches[0]! : value;
  }
  if (Array.isArray(node.anyOf)) {
    if (!isPlain(value) || typeof value.kind !== "string") return value;
    const k = value.kind.toLowerCase();
    const byKind = flatBranches(node).filter((branch) => typeof branch.properties?.kind?.const === "string" && branch.properties.kind.const.toLowerCase() === k);
    if (byKind.length === 1) return foldEnumCase(byKind[0]!, value);
    // Whole and stretch QUOTE share `kind: "QUOTE"` and have no other enum or const fields.
    if (byKind.length > 1 && new Set(byKind.map((branch) => branch.properties?.kind?.const)).size === 1) {
      return { ...value, kind: byKind[0]!.properties!.kind!.const };
    }
    return value;
  }
  if (node.type === "array" && node.items && Array.isArray(value)) {
    return value.length <= 100 ? value.map((item) => foldEnumCase(node.items!, item)) : value;
  }
  if (node.type === "object" && node.properties && isPlain(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const child = Object.hasOwn(node.properties, key) ? node.properties[key] : undefined;
      out[key] = child ? foldEnumCase(child, value[key]) : value[key];
    }
    return out;
  }
  return value;
}

/**
 * `{{ref}}`, written out as our rules write it, where the sentence names one fact and no other place: only that fact can
 * be meant. Everything is then checked as if the model had written the fact's own reference.
 */
function fillOnlyRef(raw: unknown): unknown {
  if (!isPlain(raw) || !Array.isArray(raw.blocks)) return raw;
  return { ...raw, blocks: raw.blocks.map((block: unknown) => {
    if (!isPlain(block) || block.kind !== "SENTENCE" || typeof block.text !== "string" || !Array.isArray(block.refs) || block.refs.length !== 1) return block;
    const only: unknown = block.refs[0];
    const parts = block.text.split("{{ref}}");
    if (typeof only !== "string" || !only.startsWith("f_") || parts.length !== 2 || parts.some((part) => /[{}]/.test(part))) return block;
    return { ...block, text: parts.join(`{{${only}}}`) };
  }) };
}

export function checkAnswer(raw: unknown, context: CheckInput): CheckResult {
  const normalized = fillOnlyRef(foldEnumCase(answerJsonSchema(context.kind), raw));
  const parsed = parseShape(answerSchemaFor(context.kind), normalized);
  if (!parsed.ok) return { ok: false, failures: [shapeFailure(raw)] };
  const answer = parsed.value;
  const failures: Failure[] = [];
  const fail = (code: CheckFailureCode, block: number | null) => {
    if (!failures.some((f) => f.code === code && f.block === block)) failures.push({ code, block });
  };
  /** A source is good only when it is of this turn and was really read in it. */
  const read = (ref: string, block: number | null, known: { has(ref: string): boolean }): void => {
    if (!isOfTurn(ref, context.salt)) fail("REF_OF_OTHER_TURN", block);
    else if (!known.has(ref)) fail("UNKNOWN_REF", block);
  };
  const byKind: Readonly<Record<string, { has(ref: string): boolean }>> = { f: context.facts, c: context.messages, w: context.wishes, h: context.passages };
  const notKnown = new Set<string>(answer.unknown);
  /** Sync's own statements, put to the closed form when nothing else is wrong with the answer. */
  const ours: { readonly block: number; readonly text: string; readonly cited: readonly Fact[] }[] = [];

  for (const ref of answer.unknown) {
    read(ref, null, context.facts);
    if (context.facts.get(ref)?.value !== null && context.facts.has(ref)) fail("SHAPE", null);
  }
  for (const button of answer.buttons) {
    if (button.kind === "SOURCE") read(button.message, null, context.messages);
    else if (button.kind === "DRAFT") read(button.draft, null, context.drafts);
  }

  /** Every fact this answer names, so that a sentence of ours never stands beside one that says otherwise. */
  const named = answer.blocks.flatMap((b) => (b.kind === "SENTENCE" || b.kind === "OURS" ? b.refs : []))
    .flatMap((ref): Fact[] => { const f = context.facts.get(ref); return f === undefined ? [] : [f]; });

  answer.blocks.forEach((block, at) => {
    if (block.kind === "QUOTE") {
      read(block.message, at, context.messages);
      if ("start" in block) {
        const rawText = context.messageTexts?.get(block.message);
        const cut = rawText === undefined ? null : cutQuote(rawText, block.start, block.end);
        if (cut === null || (!cut.ok && cut.reason === "INVALID")) fail("SHAPE", at);
      }
      return;
    }
    if (block.kind === "HELP") return read(block.passage, at, context.passages);
    if (block.kind === "CARD") return read(block.card, at, context.cards ?? new Map());
    if (block.kind === "OURS") {
      for (const ref of block.refs) read(ref, at, context.facts);
      const line = LINES[block.line];
      if (!needsNoFact(line) && !fitsLine(line, block.line, block.refs.map((ref) => context.facts.get(ref)), named, context.facts, context)) fail("DONE_WITHOUT_RECORD", at);
      return;
    }
    const refs: ReadonlySet<string> = new Set(block.refs);
    for (const ref of refs) read(ref, at, byKind[ref[0]!]!);
    const cited = block.refs.flatMap((ref): Fact[] => { const f = context.facts.get(ref); return f === undefined ? [] : [f]; });
    const slots = [...block.text.matchAll(SLOT_PATTERN)].map((m) => m[1]!);
    let length = block.text.length;

    for (const ref of slots) {
      if (!isOfTurn(ref, context.salt)) { fail("REF_OF_OTHER_TURN", at); continue; }
      if (ref.startsWith("m_")) {
        // A person is named only beside something of theirs: their message or wish, or a figure about them.
        length += NAME_LETTERS;
        const theirs = [...refs].some((r) => saidBy(r, context) === ref) || cited.some((f) => f.person === ref);
        if (!theirs) fail("PERSON_WITHOUT_SOURCE", at);
        continue;
      }
      if (!refs.has(ref)) fail("SLOT_NOT_IN_REFS", at);
      const fact = context.facts.get(ref);
      if (fact === undefined) fail("UNKNOWN_REF", at);
      else length += printFact(fact, fact.readAt ?? "1970-01-01T00:00:00Z").length + NAME_LETTERS;
    }
    if (length > SHOWN_LETTERS || slots.length * 2 + 1 > PARTS) fail("TOO_LONG", at);
    // An old or missing figure shows its own mark, so it has to be printed.
    for (const fact of cited) if (fact.state !== "OK" && !slots.includes(fact.ref) && !notKnown.has(fact.ref)) fail("OLD_OR_UNKNOWN_NOT_SAID", at);
    // What a member wrote, wants, agreed or promised may only be shown as a QUOTE block cut by code.
    if (block.refs.some((ref) => isHearsay(ref, context))) fail("PERSON_WITHOUT_SOURCE", at);
    if (putInMouth(block.text, refs, context) || reportsMember(block.text, cited)) fail("PERSON_WITHOUT_SOURCE", at);
    for (const code of judgeSentence(block.text, cited, false)) fail(code, at);
    ours.push({ block: at, text: block.text, cited });
  });

  if (failures.length === 0) for (const { block, text, cited } of ours) if (!mayBeSaid(text, cited, answer.buttons.some((b) => b.kind === "DRAFT"))) fail("DONE_WITHOUT_RECORD", block);
  // Cards are shown whether or not the answer names them, so an answer beside cards is not empty.
  const nothing = answer.blocks.length === 0 && answer.unknown.length === 0 && !context.cards?.size;
  if (nothing && (answer.outcome === "ANSWER" || (answer.outcome === "NEEDS_CLARIFYING" && answer.ask === "NOTHING"))) fail("EMPTY_ANSWER", null);
  if (failures.length > 0) return { ok: false, failures };
  return { ok: true, answer: { ...answer, blocks: answer.blocks.map((block) => (block.kind === "OURS" && needsNoFact(LINES[block.line]) ? { ...block, refs: [] } : block)) } as typeof answer };
}
