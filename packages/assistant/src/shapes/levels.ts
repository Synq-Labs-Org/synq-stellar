/** What can be known and who can speak fail separately. The level people meet is the more limiting of the two. */
import { z } from "zod";

/** What can be known. With the records down there is no chat at all, so that is no rung. */
export const FACT_RUNGS = ["ALL_FRESH", "SOMETHING_MISSING", "SAVED_FIGURES", "WORDS_ONLY"] as const;
/** Who can speak. */
export const VOICE_RUNGS = ["FULL", "SHORT", "FIXED", "OFF"] as const;
export type FactRung = (typeof FACT_RUNGS)[number];
export type VoiceRung = (typeof VOICE_RUNGS)[number];

export const LEVELS = {
  1: { name: "Everything", line: "" },
  2: { name: "One thing missing", line: "Something is missing. I can still help with the rest." },
  3: { name: "Saved figures", line: "I can't reach the network. These are saved figures, with their time." },
  4: { name: "Short answers", line: "Short answers for now." },
  5: { name: "Fixed answers", line: "I can't read messages just now. Tap a question." },
  6: { name: "Words only", line: "I can't read the group's figures. I won't guess them." },
  7: { name: "Off", line: "Sync's AI is off in this group. Everything else works." },
} as const;
export type Level = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export const levelSchema = z.strictObject({ facts: z.enum(FACT_RUNGS), voice: z.enum(VOICE_RUNGS) });

export function levelOf(facts: FactRung, voice: VoiceRung): Level {
  if (voice === "OFF") return 7;
  if (facts === "WORDS_ONLY") return 6;
  if (voice === "FIXED") return 5;
  if (voice === "SHORT") return 4;
  if (facts === "SAVED_FIGURES") return 3;
  return facts === "SOMETHING_MISSING" ? 2 : 1;
}
