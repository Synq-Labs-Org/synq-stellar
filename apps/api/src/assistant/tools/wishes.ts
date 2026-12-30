/**
 * The model points at wishes in messages this turn handed it; code cuts the words. A ref that was not handed out, or
 * sentences that are not in the message, are thrown away without a word. Nothing is remembered by this.
 */
import { wishWords, type ToolInput, type ToolResult } from "@sync-stellar/assistant/shapes";
import { asksSomething } from "@sync-stellar/assistant/words";
import type { Marks, Pointed } from "@sync-stellar/assistant/postgres";
import { must, refuse, type Ctx } from "./kit.ts";

export async function noteWishes(ctx: Ctx, input: ToolInput<"note_wishes">, marks: Marks | undefined): Promise<ToolResult> {
  const groupId = ctx.groupId;
  if (!ctx.turn.lookups?.cards.wishes || groupId === null) return refuse("NOT_OFFERED");
  if (!marks) return refuse("NOT_SET_UP");
  const named = input.wishes.flatMap((pointer) => {
    const message = ctx.turn.names.messages.get(pointer.message);
    return message ? [{ ...pointer, id: message.id }] : [];
  });
  // As they are now, not as they were handed out: what may no longer be read is not pointed at.
  const texts = await must(ctx, () => marks.texts(groupId, named.map((p) => p.id)));
  const found: Pointed[] = named.flatMap((pointer) => {
    const text = texts.get(pointer.id);
    const words = text === undefined ? null : wishWords(text, pointer.part);
    // A question wishes for nothing, whatever the model took it for.
    return words && !asksSomething(words.words) ? [{ messageId: pointer.id, start: words.start, stop: words.end, topic: pointer.topic }] : [];
  });
  await must(ctx, () => marks.note(ctx.turn.id, found));
  return { ok: true, facts: [], messages: [], passages: [], people: [], draft: null, more: false };
}
