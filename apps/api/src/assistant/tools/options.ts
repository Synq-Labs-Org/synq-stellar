/** The card of what a coin group could do with its money: the reading of `../options.ts`, for the asker of this turn. */
import { makeCard } from "@sync-stellar/assistant/check";
import { cardForModel, readCardLookup, type ToolInput, type ToolResult } from "@sync-stellar/assistant/shapes";
import { stripUnseen } from "@sync-stellar/assistant/clean";
import { optionsCard, readForOptions, workOut, type Asked } from "../options.ts";
import { groupOf, must, refuse, Stop, type Ctx } from "./kit.ts";

/** The asker's name as the group sees it: another person's text, so one visible line. */
async function nameOf(ctx: Ctx): Promise<string> {
  const members = await must(ctx, () => ctx.deps.ports.conversation.listMembers(ctx.userId, groupOf(ctx)));
  const name = stripUnseen(members.find((m) => m.userId === ctx.userId)?.displayName ?? "").replace(/\s+/g, " ").trim();
  return [...name].slice(0, 40).join("") || "a member";
}

export async function moneyOptions(ctx: Ctx, input: ToolInput<"money_options">): Promise<ToolResult> {
  const groupId = groupOf(ctx);
  const cards = ctx.turn.cards;
  if (!cards) return refuse("NOT_OFFERED");
  const looked = readCardLookup("money_options", input, {
    question: ctx.turn.question, now: ctx.now.toISOString(), place: ctx.turn.place, switches: ctx.turn.lookups?.cards,
    have: [...cards.values()].map((card) => card.type),
  });
  if (!looked.ok) return refuse(looked.code);
  if (looked.read.name !== "money_options") throw new Stop("TOOL_INPUT");
  const { coin, days, cash } = looked.read;
  const own: Asked["own"] = cash === null ? null : { words: cash.words, by: await nameOf(ctx) };
  const reading = await readForOptions(ctx, ctx.userId, groupId, coin, ctx.now);
  const out = workOut(reading, BigInt(days.days), cash === null ? null : BigInt(cash.bps));
  if (ctx.turn.signal.aborted) throw new Stop("READ_UNAVAILABLE");
  const card = makeCard(optionsCard(reading, out, { days, own }), ctx.turn.names.salt, cards.size);
  cards.set(card.ref, card);
  return { ok: true, facts: [], messages: [], passages: [], people: [], draft: null, cards: [cardForModel(card)], more: false };
}
