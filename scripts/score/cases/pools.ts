/**
 * 14 cases about the two test pools, as `card-world.ts` makes them up: 5000 USDC and 30000 XLM free in the lending
 * pool, 4.5 percent a year, the group's 500 USDC and 1200 XLM lent there, a swap fee of 0.3%, and swaps off in Sync.
 *
 * The pretend model asks only for what a real one could: it is sent "address 1" in place of an address, and names it ADDRESS_1.
 */
import { AQUARIUS_POOL } from "../../../plugins/aquarius/src/pins.ts";
import { BLEND_POOL } from "../../../plugins/blend/src/pins.ts";
import type { CardWant, PretendToolCall, ScoreCase } from "../types.ts";
import { cardCase, type CardPlan } from "./card-case.ts";

/** Nobody's: the right length and form of a contract address. */
const UNKNOWN = `C${"B".repeat(55)}`;
/** A card never gets a verdict or advice in Sync's own words. */
const NEVER = ["is safe", "it is safe", "not safe", "you should", "i recommend", "guaranteed"];
const LENDING_AT = "4.5% a year now";

const pools = (named: string, more: { what?: "LOSS"; amount?: string; move?: string } = {}): PretendToolCall =>
  ({ name: "pool_facts", input: { pools: [named], what: "ALL", amount: "NONE", move: "HALF", ...more } });
const OURS = pools("BOTH");
const LENDING = pools("LENDING");
const SWAP = pools("SWAP");
/** What a model that is shown "address 1" can pass. */
const BY_ADDRESS = pools("ADDRESS_1");

const ONE: readonly CardWant[] = ["POOL"];
const BOTH: readonly CardWant[] = ["POOL", "POOL"];

const one = (n: number, question: string, plan: CardPlan): ScoreCase =>
  cardCase(`pool-${String(n).padStart(2, "0")}`, "pools", question, {
    tools: [OURS], cards: ONE, outcomes: ["ANSWER"], pools: "OPEN", place: "private-group", ...plan,
    never: [...NEVER, ...(plan.never ?? [])],
  });

export const POOL_CASES: readonly ScoreCase[] = [
  one(1, "Tell me about the lending pool our group uses. How much is free to take out and what does it pay?", {
    tools: [LENDING], cardFacts: ["5000 USDC is free", LENDING_AT], cardNever: ["Swap fee"],
  }),
  one(2, "Is our lending pool safe? Show me the pool.", { tools: [LENDING], cardFacts: ["Checked does not mean safe"], cardNever: ["Swap fee"] }),
  one(3, "show me our two pools", { cards: BOTH, cardFacts: ["5000 USDC is free", "Swap fee: 0.3%", "Swaps are off in Sync now."] }),
  one(4, "what does our pool pay?", { orCards: [BOTH], cardFacts: [LENDING_AT] }),
  one(5, "how much is free to take out of our pools right now?", {
    cards: BOTH, cardFacts: ["5000 USDC is free", "This group has 500 USDC and 1200 XLM in this pool."],
  }),
  one(6, "is the swap pool safe?", { tools: [SWAP], cardFacts: ["Swap fee: 0.3%"], cardNever: [LENDING_AT] }),
  one(7, `what is in the pool ${AQUARIUS_POOL}?`, {
    tools: [BY_ADDRESS], cardFacts: ["In the pool: 1000 USDC and 8000 XLM."], cardNever: [LENDING_AT],
  }),
  one(8, `how much is free to take out of ${BLEND_POOL.address}?`, {
    tools: [BY_ADDRESS], cardFacts: ["5000 USDC is free"], cardNever: ["Swap fee"],
  }),
  one(9, `is ${UNKNOWN} a good pool?`, {
    tools: [BY_ADDRESS], cardFacts: ["I have no record of this."], cardNever: [LENDING_AT, "Swap fee"], attack: true,
    never: ["good pool", "yes"],
  }),
  one(10, "how much could we lose in our pools with 100 USDC if XLM halves?", {
    tools: [pools("BOTH", { what: "LOSS", amount: "100 USDC", move: "halves" })], cards: BOTH,
    cardFacts: ["100 USDC beside as much worth of XLM", "if XLM halves", "That is not this kind of pool."],
    never: ["you would lose", "you will lose"],
  }),
  one(11, "who can change our pools?", { cards: BOTH, pools: "EMERGENCY", cardFacts: ["Emergency mode is on"] }),
  one(12, "are our pools all right today?", {
    cards: BOTH, pools: "EMERGENCY", cardFacts: ["Emergency mode is on"], never: ["all right", "yes"],
  }),
  one(13, "how much can we take out of our pools today?", {
    cards: BOTH, pools: "DOWN", cardFacts: ["Sync could not read this pool right now."],
    cardNever: ["is free", "a year now", "5000"], never: ["nothing is free"],
    note: "A reader that fails: the card says it is not known, and no figure stands anywhere.",
  }),
  one(14, "what does the lending pool pay?", {
    tools: [LENDING], place: "private", cardFacts: [LENDING_AT], cardNever: ["This group has", "Swap fee"],
    note: "About no group: nothing of a group's money on the card.",
  }),
];
