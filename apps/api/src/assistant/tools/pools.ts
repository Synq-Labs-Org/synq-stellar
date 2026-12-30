/** The `pool_facts` tool: reads our two reviewed test pools, or answers unknown with zero fetches. */
import { makeCard } from "@sync-stellar/assistant/check";
import { addressesIn } from "@sync-stellar/assistant/clean";
import { cardForModel, readCardLookup, type Coin, type ToolInput, type ToolResult } from "@sync-stellar/assistant/shapes";
import { parsePriceMove } from "@sync-stellar/intelligence";
import { AQUARIUS_POOL } from "@sync-stellar/plugin-aquarius";
import { LENDING_POOLS } from "@sync-stellar/plugin-blend";
import { poolCards, poolTargets, type GroupPart, type LossAmount, type PoolCardMove, type SwapsStatus } from "../pools.ts";
import { MOST_CARDS, must, read, refuse, Stop, type Ctx } from "./kit.ts";

function moveOf(raw: string): PoolCardMove {
  if (raw === "HALF") return { num: 1n, den: 2n, label: "halves", defaulted: false };
  const parsed = parsePriceMove(raw);
  return parsed.ok
    ? { ...parsed.move, label: parsed.label, defaulted: false }
    : { num: 1n, den: 2n, label: "halves", defaulted: true };
}

/**
 * The group's part in one reviewed lending pool. The balances say what of a coin is lent in all pools together, and which
 * pools hold some of it; where a coin is in this pool and another, each pool's own figure is read, and not known otherwise.
 */
async function groupPartOf(ctx: Ctx, pool: string): Promise<GroupPart> {
  if (ctx.groupId === null) return { kind: "PRIVATE" };
  const service = ctx.deps.ports.assetGroups.service;
  if (!service) return { kind: "UNREAD" };
  const balances = await read(ctx, () => service.balances(ctx.userId, ctx.groupId!));
  if (!balances.ok) return { kind: "UNREAD" };
  const { mode, assets, positions } = balances.value;
  const split = (["USDC", "XLM"] as const).some((coin) => {
    const holding = positions.filter((p) => p.asset === coin).map((p) => p.pool);
    return holding.includes(pool) && holding.some((other) => other !== pool);
  });
  const each = split ? await read(ctx, () => service.poolFacts(ctx.userId, ctx.groupId!, null)) : null;
  const here = (coin: Coin): bigint | null => {
    // A group of one coin holds none of the other.
    if (mode === "EURC_ONLY" || mode === (coin === "USDC" ? "XLM_ONLY" : "USDC_ONLY")) return 0n;
    const row = assets.find((a) => a.asset === coin);
    if (!row) return null;
    const lent = BigInt(row.inPoolsAtoms);
    if (lent === 0n) return 0n;
    const pools = positions.filter((p) => p.asset === coin).map((p) => p.pool);
    if (!pools.includes(pool)) return pools.length > 0 ? 0n : null;
    if (pools.every((p) => p === pool)) return lent;
    const own = each?.ok ? each.value.pools.find((p) => p.pool === pool && p.asset === coin)?.positionAtoms : null;
    return own === null || own === undefined ? null : BigInt(own);
  };
  return { kind: "READ", USDC: here("USDC"), XLM: here("XLM") };
}

async function swapsStatusOf(ctx: Ctx): Promise<SwapsStatus> {
  const got = await read(ctx, () => ctx.deps.ports.swaps.availability());
  if (got.ok) return got.value.status;
  if (got.refusal === "CAPABILITY_UNAVAILABLE" || got.code === "NOT_SET_UP") return "DISABLED";
  return "UNKNOWN";
}

export async function poolFacts(ctx: Ctx, input: ToolInput<"pool_facts">): Promise<ToolResult> {
  const cards = ctx.turn.cards;
  if (!cards) return refuse("NOT_OFFERED");
  const looked = readCardLookup("pool_facts", input, {
    question: ctx.turn.question, now: ctx.now.toISOString(), place: ctx.turn.place, switches: ctx.turn.lookups?.cards,
    have: [...cards.values()].map((card) => card.type),
  });
  if (!looked.ok) return refuse(looked.code);
  if (looked.read.name !== "pool_facts") throw new Stop("TOOL_INPUT");
  const readers = ctx.deps.pools;
  if (!readers) return refuse("NOT_SET_UP");
  const { what, amount, move } = looked.read;
  // The model is sent "address 1", never the address: only the asker's own question says which one that is. A number it
  // has no address for stays as it is, which is a pool with no record.
  const own = addressesIn(ctx.turn.question);
  const pools = looked.read.pools.map((entry) => own.get(entry) ?? entry);
  // A pool is a contract. An account, or what stands after a coin's name ("USDC:G…"), is a coin's issuer: an answer about
  // a pool there would hide that the coin is not the real one.
  if (pools.some((entry) => entry.startsWith("G") || ctx.turn.question.includes(`:${entry}`))) return refuse("NOT_OFFERED");
  const asks = (address: string) => poolTargets(pools).includes(address);
  const [groupParts, swapsStatus] = await Promise.all([
    Promise.all(LENDING_POOLS.filter((p) => asks(p.address)).map(async (p) => [p.address, await groupPartOf(ctx, p.address)] as const))
      .then((parts) => Object.fromEntries(parts)),
    asks(AQUARIUS_POOL) ? swapsStatusOf(ctx) : "UNKNOWN" as const,
  ]);
  const lossAmount: LossAmount | null = amount ? { atoms: BigInt(amount.atoms), coin: amount.coin } : null;
  // Each pool has its own time limit: one that is slow gets a card that says so, and the other still comes.
  const made = await poolCards({
    readers: { blend: (pool) => must(ctx, () => readers.blend(pool)), aquarius: () => must(ctx, readers.aquarius) },
    question: ctx.turn.question,
    pools,
    what,
    lossAmount,
    move: what === "LOSS" ? moveOf(move) : null,
    now: ctx.now,
    groupParts,
    swapsStatus,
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
