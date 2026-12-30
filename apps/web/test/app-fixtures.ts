import { eventSchema, type ChatEvent } from "@sync-stellar/schemas";
import { chatEvent } from "./helpers.ts";

export const chatEventFor = (seq: string, payload: unknown, kind = "MESSAGE"): ChatEvent => eventSchema.parse(chatEvent(seq, kind, payload));
