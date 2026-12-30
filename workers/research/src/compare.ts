/**
 * Whether what the adapter wants to send says the same as this turn's record. What it builds is never sent; a
 * difference means that Mastra or the adapter lost or changed something, and then the turn ends.
 * The adapter cuts messages its own way (words between or after tool calls move to another message), sorts keys and
 * drops blank text: those say the same. So the two are read as one run of blocks, each with its role. Every block,
 * id, name, input, word, thought and result must be there, in order; a result may stand before words that followed
 * its call in the same reply, never before the call, and never after the next reply.
 */
import { isDeepStrictEqual } from "node:util";
import type { Message } from "@sync-stellar/assistant/shapes";

type Loose = { readonly type?: unknown; readonly [field: string]: unknown };
type Asked = { readonly role?: unknown; readonly content?: unknown };

const parsed = (content: unknown): unknown => {
  if (typeof content !== "string") return content;
  try { return JSON.parse(content) as unknown; } catch { return content; }
};

function essence(block: Loose): unknown[] | null {
  switch (block.type) {
    case "text": return String(block.text).trim() === "" ? null : ["text", String(block.text).trim()];
    case "tool_use": return ["tool_use", block.id, block.name, block.input];
    case "thinking": return ["thinking", block.thinking, block.signature];
    case "redacted_thinking": return ["redacted_thinking", block.data];
    case "tool_result": return ["tool_result", block.tool_use_id, parsed(block.content), block.is_error === true];
    default: return ["unknown"];
  }
}
type Placed = readonly [role: unknown, essence: unknown[]];

const placed = (message: Asked): Placed[] =>
  (Array.isArray(message.content) ? message.content as Loose[] : []).map(essence).filter((e) => e !== null).map((e) => [message.role, e]);

export function sameConversation(asked: unknown, record: readonly Message[]): boolean {
  if (!Array.isArray(asked)) return false;
  const theirs = (asked as Asked[]).flatMap(placed);
  let at = 0;
  for (let i = 0; i < record.length; i++) {
    const mine = record[i]!;
    const said = placed(mine);
    // A reply and the results of its calls are read together: they are what the adapter may interleave.
    const answered = mine.role === "assistant" && record[i + 1]?.content.every((b) => b.type === "tool_result") ? placed(record[++i]!) : [];
    const called = new Set<unknown>();
    let a = 0;
    let r = 0;
    while (a < said.length || r < answered.length) {
      const next = theirs[at++];
      if (a < said.length && isDeepStrictEqual(next, said[a])) {
        const [kind, id] = said[a++]![1];
        if (kind === "tool_use") called.add(id);
      } else if (r < answered.length && isDeepStrictEqual(next, answered[r]) && called.has(answered[r]![1][1])) r++;
      else return false;
    }
  }
  return at === theirs.length;
}
