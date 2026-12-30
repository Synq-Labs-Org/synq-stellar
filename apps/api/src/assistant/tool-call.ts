/** One tool call: held to its time, and nothing of its result goes to Claude that this turn cannot vouch for. */
import { createCleaner } from "@sync-stellar/assistant/clean";
import {
  LIMITS, refused, SLOT_PATTERN, toolResultSchema, type LookRecord, type ToolCall, type ToolResult,
} from "@sync-stellar/assistant/shapes";
import type { ToolPort, ToolTurn } from "./port.ts";

/** True when cleaning would change nothing outside the stand-ins of this turn's own people. */
function isClean(text: string, people: ReadonlySet<string>): boolean {
  const clean = createCleaner(new Map());
  return text.split(SLOT_PATTERN).every((piece, i) => (i % 2 === 1 ? people.has(piece) : clean(piece) === piece));
}

function vouched(turn: ToolTurn, result: ToolResult): boolean {
  if (!result.ok) return true;
  const { names } = turn;
  const people = new Set<string>(names.persons.values());
  return result.draft === null
    && (result.cards ?? []).every((card) => turn.cards?.has(card.card) === true)
    && result.facts.every((fact) => names.facts.has(fact.slot))
    && result.people.every((match) => people.has(match.person))
    && result.messages.every((message) => names.messages.has(message.ref) && people.has(message.who) && isClean(message.untrustedText, people))
    && result.passages.every((passage) => turn.passages.has(passage.ref) && names.passages.has(passage.ref));
}

export async function callToolWithLooks(tools: ToolPort, turn: Omit<ToolTurn, "signal">, call: ToolCall, timeMs: number, ended: AbortSignal): Promise<{ result: ToolResult; looks: LookRecord[] }> {
  const signal = AbortSignal.any([ended, AbortSignal.timeout(Math.max(1, timeMs))]);
  const callLooks: LookRecord[] = [];
  // A look-up writes its cards beside the turn's own, and they are kept only if it finishes.
  const cards = new Map(turn.cards);
  const full = { ...turn, signal, looks: callLooks, cards };
  let result: ToolResult;
  try {
    const late = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(new Error("late"));
      else signal.addEventListener("abort", () => reject(new Error("late")), { once: true });
    });
    const parsed = toolResultSchema.safeParse(await Promise.race([tools.run(full, call), late]));
    if (!parsed.success || !vouched(full, parsed.data)) {
      const failed = callLooks.map((entry): LookRecord => ({ ...entry, status: "FAILED" }));
      turn.looks?.push(...failed);
      return { result: refused("READ_UNAVAILABLE"), looks: failed };
    }
    result = parsed.data;
  } catch {
    const failed = callLooks.map((entry): LookRecord => ({ ...entry, status: "FAILED" }));
    turn.looks?.push(...failed);
    return { result: refused("READ_UNAVAILABLE"), looks: failed };
  }
  // The words of a refusal are ours, whatever the tool wrote beside the code.
  if (!result.ok) {
    const failed = callLooks.map((entry): LookRecord => ({ ...entry, status: "FAILED" }));
    turn.looks?.push(...failed);
    return { result: refused(result.code), looks: failed };
  }
  if (JSON.stringify(result).length > LIMITS.toolResultLetters) {
    const failed = callLooks.map((entry): LookRecord => ({ ...entry, status: "FAILED" }));
    turn.looks?.push(...failed);
    return { result: refused("READ_UNAVAILABLE"), looks: failed };
  }
  turn.looks?.push(...callLooks);
  for (const [ref, card] of cards) turn.cards?.set(ref, card);
  return { result, looks: callLooks };
}

export async function callTool(tools: ToolPort, turn: Omit<ToolTurn, "signal">, call: ToolCall, timeMs: number, ended: AbortSignal): Promise<ToolResult> {
  return (await callToolWithLooks(tools, turn, call, timeMs, ended)).result;
}
