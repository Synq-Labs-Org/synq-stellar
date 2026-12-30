/**
 * Swaps with Sync's test trader at one fixed test price. The asker proves their own half; the server checks it makes
 * exactly the quoted note, proves the trader's half and sends both in one `swap` call, which the pool takes whole or not
 * at all. Quotes live in memory and are forgotten when used or past: nothing is stored of who asked for what.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import {
  PRIVATE_FIELD, type PrivateSend, type PrivateSwapQuote, type PrivateSwapQuoteRequest, type PrivateSwapRequest,
} from "@sync-stellar/schemas";
import type { PoolFacts, PoolReader } from "./chain.ts";
import type { PersonCounts } from "./limits.ts";
import type { Caller, NoteToMake, SwapTrader, TraderNote } from "./port.ts";
import type { SendRequest, Sender } from "./sender.ts";
import { digest, spendVal } from "./xdr.ts";

/** Fixed, for testing: 1 test dollar buys 10 XLM. */
export const PRICE = { testDollarAtoms: 1n, xlmAtoms: 10n } as const;
export const PRICE_LABEL = "A fixed price for testing: 1 test dollar for 10 XLM. It is not a market rate.";
export const ROUNDING = "What you get is rounded down to a whole unit of 0.0000001, so it is at most one such unit less than the price gives.";
export const QUOTE_SECONDS = 120;
/** Below this there is no time to prove and send both halves. */
const LEAST_SECONDS = 20;
const MOST_QUOTES = 32;

export const priceOf = (giveAsset: number, give: bigint): bigint =>
  giveAsset === 1 ? give * PRICE.testDollarAtoms / PRICE.xlmAtoms : give * PRICE.xlmAtoms / PRICE.testDollarAtoms;

interface Quote {
  userId: string; getAsset: number; getAmount: bigint; oc: string; sealed: string; receive: NoteToMake; makeLeaf: string; requireLeaf: string;
  deadline: number; expiresAt: number; notes: number[];
}

/** The smallest note that is enough, else the smallest pair: a spend takes two at most. */
function pick(notes: readonly TraderNote[], amount: bigint): number[] | null {
  const sorted = [...notes].sort((a, b) => a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : a.position - b.position);
  const one = sorted.find((n) => n.amount >= amount);
  if (one) return [one.position];
  let best: { sum: bigint; positions: number[] } | null = null;
  for (let low = 0, high = sorted.length - 1; low < high;) {
    const sum = sorted[low]!.amount + sorted[high]!.amount;
    if (sum < amount) low++;
    else {
      if (!best || sum < best.sum) best = { sum, positions: [sorted[low]!.position, sorted[high]!.position] };
      high--;
    }
  }
  return best?.positions ?? null;
}

const randomField = () => (BigInt(`0x${randomBytes(64).toString("hex")}`) % PRIVATE_FIELD).toString(16).padStart(64, "0");

export function swaps(deps: {
  trader: SwapTrader | null; facts: PoolFacts; reader: PoolReader; sender: Sender; counts: PersonCounts; now?: () => number;
  invoke: (fn: string, args: xdr.ScVal[]) => SendRequest["build"];
}) {
  const { facts, reader, sender, counts } = deps;
  const clock = deps.now ?? Date.now;
  const quotes = new Map<string, Quote>();
  /** Notes of quotes being sent right now. */
  const sending = new Set<number>();
  const inflight = new Map<string, Promise<PrivateSend>>();

  const trader = (): SwapTrader => {
    if (!deps.trader) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "private.swap" });
    return deps.trader;
  };
  const prune = () => {
    for (const [id, quote] of quotes) if (quote.expiresAt <= clock()) quotes.delete(id);
  };

  async function quote(caller: Caller, input: PrivateSwapQuoteRequest): Promise<PrivateSwapQuote> {
    const own = trader();
    if (input.giveAsset === input.getAsset) throw new Refusal("ASSET_MISMATCH");
    const give = BigInt(input.giveAtoms);
    const get = priceOf(input.giveAsset, give);
    if (give > facts.maxPayIn[input.giveAsset - 1]! || get > facts.maxPayIn[input.getAsset - 1]! || get === 0n) throw new Refusal("AMOUNT_OUT_OF_RANGE");
    const giveBack = counts.take("quote", caller.userId);
    try {
      const rho = randomField();
      const oc = await own.oc(own.owner, rho);
      const makeLeaf = await own.leaf(input.giveAsset, give, oc);
      const requireLeaf = await own.leaf(input.getAsset, get, input.oc);
      const deadline = (await reader.head()).time + QUOTE_SECONDS;
      const free = await own.free(input.getAsset);
      // No await from here: two quotes must not take the same note.
      prune();
      for (const [id, q] of quotes) if (q.userId === caller.userId) quotes.delete(id);
      if (quotes.size >= MOST_QUOTES) throw new Refusal("RATE_LIMITED", { field: "TRADER_BUSY" });
      const held = new Set([...sending, ...[...quotes.values()].flatMap((q) => q.notes)]);
      const notes = pick(free.filter((n) => !held.has(n.position)), get);
      if (!notes) throw new Refusal("NOT_ENOUGH_FUNDS", { field: "TRADER" });
      const quoteId = randomUUID();
      quotes.set(quoteId, {
        userId: caller.userId, getAsset: input.getAsset, getAmount: get, oc: input.oc, sealed: input.sealed,
        receive: { asset: input.giveAsset, amount: give, rho }, makeLeaf, requireLeaf, deadline, expiresAt: clock() + QUOTE_SECONDS * 1000, notes,
      });
      return {
        quoteId, giveAtoms: input.giveAtoms, getAtoms: get.toString(), trader: { owner: own.owner, viewPublic: own.viewPublic, rho, oc },
        makeLeaf, requireLeaf, deadline,
      };
    } catch (error) {
      giveBack();
      throw error;
    }
  }

  async function run(caller: Caller, input: PrivateSwapRequest, effect: string): Promise<PrivateSend> {
    const repeated = await sender.lookup(effect);
    if (repeated) return repeated;
    const own = trader();
    const { spend } = input;
    const found = quotes.get(input.quoteId);
    if (!found || found.userId !== caller.userId || found.expiresAt <= clock()) throw new Refusal("RESOURCE_NOT_FOUND");
    const bad = (field: string) => new Refusal("REQUEST_INVALID", { field });
    const [, nf1, nf2, cm1, cm2, pubOut, pubAsset] = spend.inputs as [string, string, string, string, string, string, string];
    const { side } = spend;
    if (input.pool !== facts.pool) throw bad("pool");
    if (side.requireLeaf !== found.requireLeaf) throw bad("spend.side.requireLeaf");
    const index = cm1 === found.makeLeaf ? 0 : cm2 === found.makeLeaf ? 1 : -1;
    if (index < 0 || cm1 === cm2) throw bad("spend.inputs");
    if (BigInt(`0x${pubOut}`) !== 0n || BigInt(`0x${pubAsset}`) !== 0n || side.recipient !== null || side.fee !== "0"
      || (side.relayer !== null && side.relayer !== sender.relayer)) throw bad("spend.side");
    if (side.deadline > found.deadline) throw bad("spend.side.deadline");
    // The trader must be able to find what it is paid from its recovery code alone.
    if (!own.readable(side.sealed[index]!, found.receive)) throw bad("spend.side.sealed");

    // Used now, whatever happens: the notes stay held until this is over.
    quotes.delete(input.quoteId);
    for (const n of found.notes) sending.add(n);
    let half: Awaited<ReturnType<SwapTrader["half"]>> | null = null;
    try {
      if ((await reader.head()).time + LEAST_SECONDS > side.deadline) throw new Refusal("PAYMENT_EXPIRED");
      if (!await own.verify(spend)) throw new Refusal("PAYMENT_REFUSED", { field: "PROOF" });
      half = await own.half({
        asset: found.getAsset, notes: found.notes, pay: { amount: found.getAmount, oc: found.oc, sealed: found.sealed },
        receive: found.receive, requireLeaf: found.makeLeaf, deadline: side.deadline,
      });
      const mine = half.spend;
      // The trader puts its change first or second, so that the place does not tell which it is.
      if (!mine.inputs.slice(3, 5).includes(found.requireLeaf) || mine.side.requireLeaf !== found.makeLeaf || mine.side.recipient !== null
        || BigInt(`0x${mine.inputs[5]}`) !== 0n || mine.side.deadline > side.deadline) throw new Refusal("PAYMENT_REFUSED", { field: "TRADER" });
      const result = await sender.send({
        kind: "SWAP", effect, nullifiers: [nf1, nf2, mine.inputs[1]!, mine.inputs[2]!], deadline: Math.min(side.deadline, mine.side.deadline),
        build: deps.invoke("swap", [spendVal(spend), spendVal(mine)]), admit: () => counts.take("swap", caller.userId),
      });
      if (result.state === "FAILED" || result.state === "EXPIRED") half.dropped();
      return result;
    } catch (error) {
      // The sender throws only before it sends, so the trader's notes are free again.
      half?.dropped();
      throw error;
    } finally {
      for (const n of found.notes) sending.delete(n);
    }
  }

  return {
    on: () => deps.trader !== null,
    quote,
    swap(caller: Caller, input: PrivateSwapRequest): Promise<PrivateSend> {
      const effect = digest(["SWAP", input.spend.inputs, input.spend.side]);
      const running = inflight.get(effect);
      if (running) return running;
      const started = run(caller, input, effect).finally(() => { inflight.delete(effect); });
      inflight.set(effect, started);
      return started;
    },
    prune,
  };
}
