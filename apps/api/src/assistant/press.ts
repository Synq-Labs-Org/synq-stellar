/**
 * An option of a card, pressed. The request names the answer and the option and nothing else. The values are worked out
 * again from the ledger as it is now, for the member who pressed; if it has moved since the card was made, nothing is
 * filled. Nothing is stored, proposed or signed.
 */
import type { Turns } from "@sync-stellar/assistant/postgres";
import { CARD_SWITCHES, REASONS, type Lookups, type ReasonCode } from "@sync-stellar/assistant/shapes";
import { z } from "zod";
import { fillChangeSchema, fillChanges } from "./fill.ts";
import { NOTICE } from "./notice.ts";
import { optionWords, workOut } from "./options.ts";
import type { ToolPort } from "./port.ts";
import type { Store } from "./store.ts";
import { Stop } from "./tools/kit.ts";

export const pressedSchema = z.union([
  z.strictObject({
    ok: z.literal(true), groupId: z.uuid(), coin: z.enum(["USDC", "XLM"]), mode: z.enum(["USDC_ONLY", "XLM_ONLY", "MIXED"]),
    /** Of the rules in force the changes are counted from: a form that shows other rules fills nothing. */
    rulesHash: z.string().nullable(),
    /** The option as it is now, to be said above the filled form. */
    name: z.string(), worst: z.string(), morePower: z.boolean(),
    changes: z.array(fillChangeSchema),
  }),
  z.strictObject({ ok: z.literal(false), reason: z.string(), sentence: z.string() }),
]);
export type Pressed = z.infer<typeof pressedSchema>;
export type Press = (userId: string, turnId: string | null, option: string) => Promise<Pressed>;

/** A card of the answer and a place in it: `k_….1`. */
const OPTION = /^(k_[bcdfghjklmnpqrstvwxz]{8}_[bcdfghjklmnpqrstvwxz]{1,4})\.([0-3])$/;
const READ_MS = 5_000;
/** Days only change what income is shown, never what would be written. */
const DAYS = 30n;

const no = (reason: ReasonCode): Pressed => ({ ok: false, reason, sentence: REASONS[reason] });

export function createPress(deps: {
  turns: Pick<Turns, "seen">; store: Pick<Store, "standing" | "everythingOn">; tools: ToolPort; lookups?: Lookups | undefined;
}): Press {
  return async (userId, turnId, option) => {
    if (!(deps.lookups?.cards ?? CARD_SWITCHES).money_options || !deps.tools.options) return no("NOT_OFFERED");
    const at = OPTION.exec(option);
    const turn = at && turnId ? await deps.turns.seen(userId, turnId) : null;
    const card = turn?.answer.cards?.find((c) => c.type === "OPTIONS" && c.ref === at![1]);
    const pressed = card?.type === "OPTIONS" ? card.body.options[Number(at![2])] : undefined;
    if (!turn || card?.type !== "OPTIONS" || !pressed) return no("NOT_FOUND");
    if (pressed.share === null) return no("NOT_OFFERED");
    if (!(await deps.store.everythingOn())) return no("AI_OFF");
    const standing = await deps.store.standing(userId, turn.groupId, NOTICE.version);
    if (!standing.allowed) return no("GROUP_NOT_ALLOWED");
    if (!standing.on) return no("GROUP_OFF");
    try {
      const reading = await deps.tools.options(userId, turn.groupId, card.body.coin, AbortSignal.timeout(READ_MS));
      const share = BigInt(pressed.share);
      const found = workOut(reading, DAYS, pressed.kind === "ASKED" ? share : null).options.find((o) => o.kind !== "NOW" && o.cashBps === share);
      if (reading.basis !== card.body.basis || !found || reading.pool === null) return no("CHANGED");
      const words = optionWords(found, reading, DAYS, pressed.asked && { by: pressed.asked.by, words: pressed.asked.wrote });
      return {
        ok: true, groupId: turn.groupId, coin: reading.coin, mode: reading.mode, rulesHash: reading.rulesHash,
        name: words.name, worst: words.worst, morePower: words.rules === "MORE_POWER", changes: fillChanges(found, reading.coin, reading.pool),
      };
    } catch (error) {
      return no(error instanceof Stop ? error.code : "READ_UNAVAILABLE");
    }
  };
}
