/** One question: begin, Mastra's loop over the frames, the answer. */
import { CAGE_LIMITS, fromCageSchema, parseShape, tooDeep, type FromCage } from "@sync-stellar/assistant/shapes";
import { mayStart } from "./allowed.ts";
import { openChannel } from "./channel.ts";
import { createConversation } from "./conversation.ts";
import { fail, startedWith } from "./guard.ts";

/**
 * The answer as a frame. The API reads Claude's own words and judges and repairs them itself, so words that do not
 * make a frame go as an empty one.
 */
function answerFrame(words: string): FromCage {
  const empty: FromCage = { type: "answer", answer: {} };
  try {
    const frame = { type: "answer", answer: JSON.parse(words) as unknown };
    const line = JSON.stringify(frame);
    const parsed = !tooDeep(line) && Buffer.byteLength(line) < CAGE_LIMITS.lineBytes ? parseShape(fromCageSchema, frame) : null;
    return parsed?.ok ? frame as FromCage : empty;
  } catch {
    return empty;
  }
}

export async function start(): Promise<void> {
  if (!mayStart(startedWith)) return fail("CRASH");
  // Mastra is loaded only now.
  const { runAgent } = await import("./agent.ts");
  const channel = openChannel();
  const begin = await channel.next();
  if (begin.type !== "begin") return fail("BAD_REPLY");
  const conversation = createConversation(channel, begin.kind, begin.messages);
  await runAgent(begin.kind, begin.messages, conversation);
  if (conversation.finished === null) return fail(conversation.spent ? "LIMIT" : "CRASH");
  // The API says `stop`, and the channel ends the process.
  await channel.next(answerFrame(conversation.finished));
}
