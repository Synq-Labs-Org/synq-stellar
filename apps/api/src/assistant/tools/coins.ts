/**
 * The three cards about the real market: one coin, the mood, and what happened before. Each reads our own records only,
 * makes its cards by code, and gives the model a reference, a type and a title. None of it becomes a fact of the turn,
 * so no sum, preview, option or form can take a price or the mood from here.
 */
import { makeCard, type CardDraft } from "@sync-stellar/assistant/check";
import { addressesIn, falseCoins } from "@sync-stellar/assistant/clean";
import { cardForModel, locate, readCardLookup, type CardLookupName, type CardRead, type ReasonCode, type ToolInput, type ToolResult } from "@sync-stellar/assistant/shapes";
import { coinCards } from "../coins.ts";
import { lookBackCard } from "../look-back.ts";
import type { MarketRecords } from "../market-records.ts";
import { moodCard } from "../mood.ts";
import { MOST_CARDS, must, refuse, Stop, type Ctx } from "./kit.ts";

const COIN_DAYS_ID = "stellar:native";

type Made = { readonly ok: true; readonly drafts: readonly CardDraft[] } | { readonly ok: false; readonly code: ReasonCode };

async function look(ctx: Ctx, name: CardLookupName, input: unknown, make: (read: CardRead, records: MarketRecords, now: Date) => Promise<Made>): Promise<ToolResult> {
  const cards = ctx.turn.cards;
  if (!cards) return refuse("NOT_OFFERED");
  const looked = readCardLookup(name, input, {
    question: ctx.turn.question, now: ctx.now.toISOString(), place: ctx.turn.place, switches: ctx.turn.lookups?.cards,
    have: [...cards.values()].map((card) => card.type),
  });
  if (!looked.ok) return refuse(looked.code);
  const records = ctx.deps.records;
  if (!records) return refuse("NOT_SET_UP");
  const made = await must(ctx, async () => {
    // The newer of our clock and our records' own times: a clock running behind makes nothing old look new.
    const latest = await records.newest();
    return make(looked.read, records, latest && latest > ctx.now ? latest : ctx.now);
  });
  if (!made.ok) return refuse(made.code);
  if (ctx.turn.signal.aborted) throw new Stop("READ_UNAVAILABLE");
  if (cards.size + made.drafts.length > MOST_CARDS) return refuse("NOT_OFFERED");
  const shown = made.drafts.map((draft) => {
    const card = makeCard(draft, ctx.turn.names.salt, cards.size);
    cards.set(card.ref, card);
    return cardForModel(card);
  });
  return { ok: true, facts: [], messages: [], passages: [], people: [], draft: null, cards: shown, more: false };
}

/**
 * The asker's own words for the coin, where the model wrote them otherwise: in other capitals, or, since it is shown a
 * note in place of a name in look-alike letters, by whatever it calls that name.
 */
function meant(question: string, coin: string): string {
  if (locate(question, coin) !== null) return coin;
  // Capitals may be longer or shorter than their small letters, so only a text that keeps its length is read this way.
  const small = question.toLowerCase();
  const typed = small.length === question.length ? locate(small, coin.toLowerCase()) : null;
  const fake = falseCoins(question)[0];
  return typed ? question.slice(typed.start, typed.end) : fake ? question.slice(fake.start, fake.end) : coin;
}

/**
 * The model is sent "address 1", never the address: only the asker's own question says which one that is. A number it
 * has no address for stays as it is, which is not the asker's words and is refused.
 */
function ownAddresses(question: string, words: string): string {
  const own = addressesIn(question);
  let address: string | undefined;
  const whole = words.replace(/address [0-9]+/gi, (name) => {
    const found = own.get(name.toLowerCase());
    address ??= found;
    return found ?? name;
  });
  // Words around it that do not stand in the question are left out: the address alone says which coin was meant.
  return address === undefined || locate(question, whole) !== null && whole.length <= 64 ? whole : address;
}

export const coinFacts = (ctx: Ctx, input: ToolInput<"coin_facts">): Promise<ToolResult> =>
  look(ctx, "coin_facts", { ...input, coin: meant(ctx.turn.question, ownAddresses(ctx.turn.question, input.coin)) }, async (read, records, now) => {
    if (read.name !== "coin_facts") throw new Stop("TOOL_INPUT");
    return coinCards(records, ctx.turn.question, read.coin, now);
  });

export function mood(ctx: Ctx, input: ToolInput<"mood">): Promise<ToolResult> | ToolResult {
  return look(ctx, "mood", input, async (_read, records, now) => ({ ok: true, drafts: [moodCard(await records.mood(), now)] }));
}

export const lookBackTool = (ctx: Ctx, input: ToolInput<"look_back">): Promise<ToolResult> =>
  look(ctx, "look_back", input, async (read, records, now) => {
    if (read.name !== "look_back") throw new Stop("TOOL_INPUT");
    const made = lookBackCard(await records.days(COIN_DAYS_ID), read, now);
    return made.ok ? { ok: true, drafts: [made.draft] } : made;
  });
