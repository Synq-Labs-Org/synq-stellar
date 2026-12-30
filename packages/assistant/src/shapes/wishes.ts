/**
 * What the reader of wishes may return: which of the asker's own messages, which whole sentences of it, and a topic
 * from a closed list. Never text. Code keeps the words it finds there, and the person confirms them.
 */
import { z } from "zod";
import { messageRefSchema } from "./refs.ts";
import { sentences } from "./words.ts";

export const WISH_TOPICS = ["GOAL", "TIMING", "TASTE_FOR_RISK", "THINGS_TO_AVOID", "HOW_TO_EXPLAIN"] as const;
export type WishTopic = (typeof WISH_TOPICS)[number];

export const wishPointerSchema = z.strictObject({
  message: messageRefSchema,
  topic: z.enum(WISH_TOPICS),
  part: z.union([
    z.strictObject({ kind: z.literal("WHOLE_MESSAGE") }),
    /** Counted from 0, both ends included, as `sentences` splits the message. */
    z.strictObject({ kind: z.literal("SENTENCES"), first: z.int().min(0).max(4_000), last: z.int().min(0).max(4_000) }),
  ]),
});
export type WishPointer = z.infer<typeof wishPointerSchema>;
export const understandingSchema = z.strictObject({ wishes: z.array(wishPointerSchema).max(5) });

/** The words a pointer means, or null. The caller has checked that the message is the asker's own. */
export function wishWords(message: string, part: WishPointer["part"]): { readonly words: string; readonly start: number; readonly end: number } | null {
  if (part.kind === "WHOLE_MESSAGE") return message.trim() === "" ? null : { words: message, start: 0, end: message.length };
  const all = sentences(message);
  const from = all[part.first];
  const to = all[part.last];
  if (from === undefined || to === undefined || part.last < part.first) return null;
  return { words: message.slice(from.start, to.end), start: from.start, end: to.end };
}
