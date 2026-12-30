/**
 * What Sync tells a group when something needs them. The chat event holds figures and times, never sentences: the words
 * are made here, by one function, for the server and the page alike. Browser-safe.
 */
import { z } from "zod";
import { atomsSchema, timestampSchema } from "./common.ts";

const coin = z.enum(["USDC", "XLM", "EURC"]);
const part = z.object({ coin, partAtoms: atomsSchema.nullable() });
const common = { phase: z.enum(["OPEN", "OVER"]), since: timestampSchema, at: timestampSchema };
/** The pool a group's money is in no longer concerns it, so the card ends without saying the pool is well. */
const gone = z.literal("NO_EXPOSURE").optional();

export const watchAlertSchema = z.discriminatedUnion("alert", [
  z.object({ alert: z.literal("CASH_LOW"), ...common, coin, cashAtoms: atomsSchema, neededAtoms: atomsSchema, over: z.literal("NO_RULES").optional() }),
  z.object({
    alert: z.literal("ENDING"), ...common, what: z.enum(["RULES", "AGENT"]), stage: z.enum(["DAYS_14", "DAYS_3", "DAY_1", "ENDED"]),
    endsAt: timestampSchema, over: z.enum(["REPLACED", "AGENT_STOPPED"]).optional(), newEndsAt: timestampSchema.optional(),
  }),
  z.object({ alert: z.literal("AGENT_REFUSED"), ...common, times: z.number().int().nonnegative() }),
  z.object({
    alert: z.literal("PROPOSAL_WAITING"), ...common, deadline: timestampSchema, rulesNow: z.enum(["IN_FORCE", "NONE"]),
    over: z.enum(["ACTIVE", "EXPIRED", "GONE"]).optional(),
  }),
  z.object({ alert: z.literal("POOL_STOPPED"), ...common, why: z.enum(["ON_ICE", "FROZEN", "NOT_OPEN", "COIN_OFF"]), coins: z.array(part).min(1), over: gone }),
  z.object({ alert: z.literal("BACKSTOP_SHORT"), ...common, coins: z.array(part).min(1), over: gone }),
  z.object({ alert: z.literal("LENT_OUT"), ...common, coin, partAtoms: atomsSchema.nullable(), usedBps: z.number().int().min(0).max(10_000), over: gone }),
  z.object({ alert: z.literal("FREE_LOW"), ...common, coin, partAtoms: atomsSchema, freeAtoms: atomsSchema, over: gone }),
  z.object({ alert: z.literal("POOL_CODE"), ...common, over: gone }),
  z.object({ alert: z.literal("CANNOT_CHECK"), ...common }),
]);
export type WatchAlert = z.infer<typeof watchAlertSchema>;

/** The only places a card may offer to take somebody. */
export const WATCH_PLACES = { MONEY: "Money", RULES: "Rules", DECISIONS: "Decisions", PAUSE: "Pause (lifting it needs everybody)", LEAVE: "Leave" } as const;
export type WatchPlace = keyof typeof WATCH_PLACES;

const PLACES: Record<WatchAlert["alert"], readonly WatchPlace[]> = {
  CASH_LOW: ["MONEY"], ENDING: ["RULES"], AGENT_REFUSED: ["DECISIONS", "PAUSE"], PROPOSAL_WAITING: ["DECISIONS"],
  POOL_STOPPED: ["MONEY", "PAUSE"], BACKSTOP_SHORT: ["MONEY", "PAUSE"], LENT_OUT: ["MONEY", "PAUSE"], FREE_LOW: ["MONEY", "PAUSE"],
  POOL_CODE: ["MONEY", "PAUSE"], CANNOT_CHECK: ["MONEY"],
};
/** "Leave" is always one of them. A card saying something is over offers nothing else. */
export const watchPlaces = (card: WatchAlert): WatchPlace[] => [...(card.phase === "OPEN" ? PLACES[card.alert] : []), "LEAVE"];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function watchTime(iso: string): string {
  const t = new Date(iso);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]} ${t.getUTCFullYear()}, ${two(t.getUTCHours())}:${two(t.getUTCMinutes())} UTC`;
}
/** Seven-decimal atoms as a person writes them: 1,234.5 */
function amount(atoms: string): string {
  const value = BigInt(atoms);
  const whole = String(value / 10_000_000n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const rest = String(value % 10_000_000n).padStart(7, "0").replace(/0+$/, "");
  return rest ? `${whole}.${rest}` : whole;
}

const LEAVE = "Anyone can still leave with their share.";
const TAKE_OUT = "Leave shows what can be taken out now.";
const PAUSE = "Any member can pause the group; lifting a pause needs everybody.";

/** How much of the group's money sits in the pool, as far as it could be read. */
function held(coins: readonly { coin: string; partAtoms: string | null }[]): string {
  if (coins.some((c) => c.partAtoms === null)) return "Sync cannot read how much of the group's money is there.";
  const some = coins.filter((c) => c.partAtoms !== "0");
  if (!some.length) return "Your group has nothing there now.";
  return `Your group has ${some.map((c) => `${amount(c.partAtoms!)} ${c.coin}`).join(" and ")} there (test money).`;
}
const NO_EXPOSURE = "This is over for this group: it has nothing in that pool now and its rules no longer name it.";

export function watchWords(card: WatchAlert): string {
  const since = watchTime(card.since);
  const at = watchTime(card.at);
  const over = card.phase === "OVER";
  switch (card.alert) {
    case "CASH_LOW": {
      if (!over) {
        return `Since ${since} the group has ${amount(card.cashAtoms)} ${card.coin} free, under the ${amount(card.neededAtoms)} ${card.coin} its signed rules keep ready (test money). Paying a withdrawal in cash may have to wait for money to come back from lending. ${LEAVE}`;
      }
      if (card.over === "NO_RULES") return `This is over: the group has no rules in force, so no cash has to be kept ready. ${LEAVE}`;
      return `This is over: as of ${at} the group has ${amount(card.cashAtoms)} ${card.coin} free, and its rules keep ${amount(card.neededAtoms)} ${card.coin} ready (test money).`;
    }
    case "ENDING": {
      const ends = watchTime(card.endsAt);
      const name = card.what === "RULES" ? "The group's rules" : "The agent's permission";
      if (over) {
        if (card.over === "AGENT_STOPPED") return `This is over: the agent was stopped, so its end date of ${ends} no longer counts.`;
        const now = card.newEndsAt ? ` The rules now in force end on ${watchTime(card.newEndsAt)}.` : "";
        return `This is over: new rules replaced the ones behind the end date of ${ends}.${now}`;
      }
      if (card.stage === "ENDED") return `${name} ended on ${ends}. The agent no longer lends or brings lent money back. ${LEAVE}`;
      const left = { DAYS_14: "within 14 days", DAYS_3: "within 3 days", DAY_1: "within 24 hours" }[card.stage];
      return card.what === "RULES"
        ? `${name} end on ${ends}, ${left}. After that the agent can neither lend nor bring lent money back. New rules need signing. ${LEAVE}`
        : `${name} ends on ${ends}, ${left}. After that it can neither lend nor bring lent money back, though the rules stand. ${LEAVE}`;
    }
    case "AGENT_REFUSED":
      return over
        ? `This is over: the lending agent has not been refused in the hour before ${at}. ${LEAVE}`
        : `Between ${since} and ${at} the lending agent was refused ${card.times} times. None of those moves happened. Its earlier lines in this chat show what was refused. ${LEAVE}`;
    case "PROPOSAL_WAITING": {
      const deadline = watchTime(card.deadline);
      if (over) {
        if (card.over === "ACTIVE") return "This is over: the proposed rules are now in force.";
        if (card.over === "EXPIRED") return `This is over: the time to sign the proposed rules ran out on ${deadline}. Nothing changed.`;
        return "This is over: that proposal is no longer open.";
      }
      const until = card.rulesNow === "IN_FORCE" ? "Until they start, the present rules stay." : "The group has no rules in force until then.";
      return `New rules are waiting for signatures, and the time to sign ends on ${deadline}, less than a day away. ${until} Open Decisions to read them. ${LEAVE}`;
    }
    case "POOL_STOPPED": {
      if (over) return card.over ? NO_EXPOSURE : `This is over: as of ${at} the lending pool takes ${card.coins.map((c) => c.coin).join(" and ")} again.`;
      const what = card.why === "ON_ICE" ? "is on ice" : card.why === "FROZEN" ? "is frozen"
        : card.why === "NOT_OPEN" ? "is not open" : `has switched ${card.coins.map((c) => c.coin).join(" and ")} off`;
      return `Since ${since} the lending pool ${what}: it takes no new ${card.coins.map((c) => c.coin).join(" or ")}. ${held(card.coins)} ${PAUSE} ${TAKE_OUT}`;
    }
    case "BACKSTOP_SHORT":
      if (over) return card.over ? NO_EXPOSURE : `This is over: as of ${at} the pool's backstop meets its minimum again.`;
      return `Since ${since} the pool's backstop, money set aside to cover the pool's losses, is under the pool's own minimum. ${held(card.coins)} ${PAUSE} ${TAKE_OUT}`;
    case "LENT_OUT":
      if (over) return card.over ? NO_EXPOSURE : `This is over: as of ${at} ${Math.floor(card.usedBps / 100)}% of the pool's ${card.coin} is lent out.`;
      return `Since ${since} more than 95% of the pool's ${card.coin} has been lent out. ${held([card])} Taking it out may have to wait until borrowers repay. ${TAKE_OUT}`;
    case "FREE_LOW":
      if (over) {
        return card.over ? NO_EXPOSURE
          : `This is over: as of ${at} the pool has ${amount(card.freeAtoms)} ${card.coin} free, and your group has ${amount(card.partAtoms)} ${card.coin} there (test money).`;
      }
      return `Since ${since} the pool has ${amount(card.freeAtoms)} ${card.coin} free to take out, less than a tenth of the ${amount(card.partAtoms)} ${card.coin} your group has there (test money). Taking it out may have to wait. ${TAKE_OUT}`;
    case "POOL_CODE":
      if (over) return card.over ? NO_EXPOSURE : `This is over: as of ${at} the lending pool runs the reviewed code again.`;
      return `Since ${since} the lending pool has been running code that Sync has not reviewed. Sync reads no figures from it and lends nothing new to it. ${PAUSE} ${TAKE_OUT}`;
    case "CANNOT_CHECK":
      return over
        ? `This is over: Sync can check this group's money again as of ${at}.`
        : `Sync cannot check this group's money since ${since}. This says nothing about the money itself, but a warning may not come in time. ${LEAVE}`;
  }
}
