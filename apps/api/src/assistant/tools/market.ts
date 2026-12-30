/**
 * Prices and rates as the strategies page has them, and what a deposit or leaving would give now, from the previews
 * those pages ask. A preview is an estimate: it prepares nothing and keeps no record.
 */
import {
  amountInWords, coinInWords, locate, mayFillDraft, type AmountSource, type ToolInput,
} from "@sync-stellar/assistant/shapes";
import { formatAtoms } from "@sync-stellar/domain";
import {
  amount, done, groupOf, money, must, read, refuse, short, unknown, words, type Coin, type FactCoin, type Ctx, type Draft,
} from "./kit.ts";
import { coinService, kindOf } from "./group-money.ts";

/** What the pool's status lets in. `takes` is what the pool and its backstop say of new money, null when not read. */
function stateWords(status: number, takes: boolean | null, coin: FactCoin): string | null {
  if (status >= 6) return `the pool is being set up: it takes no new ${coin}`;
  if (status >= 4) return `the pool is frozen: it takes no new ${coin}`;
  if (status >= 2) return "the pool is on ice: Sync puts nothing new in";
  return takes === null ? null : takes ? `the pool takes new ${coin}` : `the pool takes no new ${coin} now`;
}

/** The reviewed test pool for a coin group: its rate, how full it is, what it can pay and its state. */
async function coinPool(ctx: Ctx, what: "LENDING_RATES" | "POOL_CASH", coin: Coin | "ANY") {
  const groupId = groupOf(ctx);
  const service = coinService(ctx);
  const [view, reviewed] = await Promise.all([
    must(ctx, () => service.view(ctx.userId, groupId)), must(ctx, () => service.reviewedPools(ctx.userId, groupId)),
  ]);
  const label = what === "LENDING_RATES" ? "LENDING_RATE" : "POOL_CASH";
  const facts: Draft[] = [];
  for (const { asset, contract } of view.assets) {
    if (coin !== "ANY" && asset !== coin) continue;
    const listed = reviewed.coins.find((c) => c.asset === asset)?.pools[0];
    if (!listed) {
      facts.push(unknown(ctx, label, { coin: asset }, "NOT_OFFERED"));
      continue;
    }
    const lending = ctx.deps.lending;
    const got = lending ? await read(ctx, () => lending(listed.pool, contract)) : null;
    if (!got?.ok) {
      facts.push(unknown(ctx, label, { source: "LEDGER", coin: asset }));
      continue;
    }
    const pool = got.value;
    const about = { source: "LEDGER" as const, coin: asset, at: new Date(Number(pool.readAt) * 1000) };
    if (what === "LENDING_RATES") {
      // To a millionth: the test pool pays so little that hundredths would call it nothing. Cut, never rounded up.
      facts.push(words(ctx, "LENDING_RATE", `${asset}: ${formatAtoms(pool.supplyAprWad / 10n ** 12n, 4)}% a year, not compounded, pool ${short(listed.pool)}`, about));
      // Rounded up: a fuller pool is never called emptier.
      facts.push(words(ctx, "POOL_FULL", `${formatAtoms((pool.utilisation7 + 999n) / 1_000n, 2)}% of the pool's ${asset} is lent out`, about));
    } else facts.push(money(ctx, "POOL_CASH", asset, pool.freeAtoms, about));
    const state = stateWords(pool.status, listed.takesDeposits, asset);
    facts.push(state === null ? unknown(ctx, "POOL_STATE", { source: "LEDGER", coin: asset }) : words(ctx, "POOL_STATE", state, about));
  }
  return done(ctx, { facts: facts.length ? facts : [unknown(ctx, label, {}, "NOT_OFFERED")] });
}

export async function marketFacts(ctx: Ctx, input: ToolInput<"market_facts">) {
  const { what, coin } = input;
  const label = what === "PRICE" ? "PRICE" : what === "LENDING_RATES" ? "LENDING_RATE" : "POOL_CASH";
  const notOffered = () => done(ctx, { facts: [unknown(ctx, label, {}, "NOT_OFFERED")] });
  if (ctx.groupId === null) return notOffered();
  // A coin group has no price here; its pool is shown where the operator has switched that on.
  if ((await kindOf(ctx)) === "COINS") return what === "PRICE" || !ctx.turn.lookups?.coinMarket ? notOffered() : coinPool(ctx, what, coin);
  // Prices and rates are read for an older group's own pools; no page shows them otherwise.
  if (what === "POOL_CASH") return notOffered();
  const snapshot = await must(ctx, () => ctx.deps.ports.market.snapshot(ctx.userId, groupOf(ctx)));
  const facts: Draft[] = [];
  if (what === "PRICE") {
    for (const row of snapshot.observations) {
      const of = row.pair.split("/")[0];
      const rowCoin: Coin | undefined = of === "USDC" || of === "XLM" ? of : undefined;
      if (coin !== "ANY" && rowCoin !== coin) continue;
      const about = { source: "PRICE_FEED" as const, coin: rowCoin };
      // Sources that disagree as a whole are not used, however each reads alone.
      if (snapshot.quality === "DIVERGENT" || row.quality === "DIVERGENT") facts.push(unknown(ctx, "PRICE", about, "DISPUTED"));
      else if (row.quality !== "OK") facts.push(unknown(ctx, "PRICE", about));
      else {
        const price = formatAtoms(BigInt(row.priceAtoms), row.decimals);
        facts.push(words(ctx, "PRICE", `${row.pair} from ${row.source}: ${price}`, { ...about, at: row.writtenAt ?? row.observedAt, ledger: row.ledger }));
      }
    }
  } else {
    const kind = { APR: "a year, not compounded", APY: "a year, compounded", FIXED_MATURITY: "in all if held to its end date" } as const;
    for (const rate of snapshot.rates) {
      if (rate.quality !== "OK") {
        facts.push(unknown(ctx, "LENDING_RATE", { source: "LEDGER" }, rate.quality === "DIVERGENT" ? "DISPUTED" : "UNKNOWN"));
        continue;
      }
      // 1e18 is 100%, so a hundredth of a percent is 1e14.
      const bps = Number(BigInt(rate.rateWad) / 100_000_000_000_000n);
      const about = { source: "LEDGER" as const, at: rate.observedAt, ledger: rate.ledger };
      facts.push(words(ctx, "LENDING_RATE", `${formatAtoms(BigInt(bps), 2)}% ${kind[rate.type]}, pool ${short(rate.pool)}`, about));
    }
  }
  return done(ctx, { facts: facts.length ? facts : [unknown(ctx, label)] });
}

/** The amount the source points at, or the code that says why there is none. */
function pointedAt(ctx: Ctx, source: AmountSource, coin: Coin): { atoms: string } | { code: "NOTHING_SAID" | "NOT_YOUR_WORDS" | "OUT_OF_RANGE" } {
  if (source.from === "NONE") return { code: "NOTHING_SAID" };
  if (source.from === "QUESTION") {
    if (locate(ctx.turn.question, source.words) === null) return { code: "NOT_YOUR_WORDS" };
    const atoms = amountInWords(source.words);
    return atoms === null ? { code: "OUT_OF_RANGE" } : { atoms };
  }
  const fact = ctx.turn.names.facts.get(source.fact);
  // Only a figure that is the asker's own, from the ledger, in that coin.
  if (!fact || !mayFillDraft(fact) || fact.assetId === null || !fact.assetId.includes(`:${coin}`)) return { code: "OUT_OF_RANGE" };
  return fact.value.kind === "MONEY" ? { atoms: fact.value.atoms } : { code: "OUT_OF_RANGE" };
}

const ESTIMATE = "an estimate now, not a promise";

export async function preview(ctx: Ctx, input: ToolInput<"preview">) {
  const asked = input.preview;
  // No read gives a swap's price without preparing one.
  if (asked.kind === "SWAP") return done(ctx, { facts: [unknown(ctx, "PREVIEW_RECEIVE", {}, "NOT_OFFERED")] });
  const groupId = groupOf(ctx);
  // What leaving pays is the asker's own holding, which a group answer would show to everybody.
  if (asked.kind === "LEAVE" && ctx.turn.place === "GROUP") return refuse("NOT_OFFERED");
  if ((await kindOf(ctx)) !== "COINS") return done(ctx, { facts: [unknown(ctx, "PREVIEW_RECEIVE", {}, "NOT_OFFERED")] });
  const service = coinService(ctx);
  const about = { source: "LEDGER" as const };

  if (asked.kind === "DEPOSIT") {
    if (locate(ctx.turn.question, asked.coin) === null) return refuse("NOT_YOUR_WORDS");
    const coin = coinInWords(asked.coin);
    if (coin === null) return refuse("OUT_OF_RANGE");
    const put = pointedAt(ctx, asked.amount, coin);
    if ("code" in put) return refuse(put.code);
    const quote = await must(ctx, () => service.depositPreview(ctx.userId, groupId, { asset: coin, amountAtoms: put.atoms }));
    return done(ctx, { facts: [
      words(ctx, "PREVIEW_RECEIVE", `putting in ${amount(put.atoms, coin)}: about ${group(quote.sharesAtoms)} shares, ${ESTIMATE}`, about),
      ...(quote.priced ? [words(ctx, "PREVIEW_RECEIVE", "this deposit would be made at a price, which costs the width of the price band", about)] : []),
    ] });
  }

  // Only the whole of the asker's shares: any other part would be worked out here and nowhere else.
  if (locate(ctx.turn.question, asked.percent) === null) return refuse("NOT_YOUR_WORDS");
  if (!/^(100 ?%|100 percent|all|everything)$/i.test(asked.percent)) return refuse("NOT_OFFERED");
  const balances = await must(ctx, () => service.balances(ctx.userId, groupId));
  const free = BigInt(balances.me.sharesAtoms) - BigInt(balances.me.lockedSharesAtoms);
  if (free <= 0n) return done(ctx, { facts: [words(ctx, "PREVIEW_RECEIVE", "you hold no share that is free to leave with", about)] });
  const quote = await must(ctx, () => service.exitPreview(ctx.userId, groupId, free));
  const parts = ([["USDC", quote.claim.usdcAtoms], ["XLM", quote.claim.xlmAtoms]] as const).filter(([, atoms]) => atoms !== "0");
  return done(ctx, { facts: parts.length
    ? parts.map(([coin, atoms]) => money(ctx, "PREVIEW_RECEIVE", coin, atoms, about))
    : [words(ctx, "PREVIEW_RECEIVE", `leaving would pay nothing now, ${ESTIMATE}`, about)] });
}

/** Grouped in threes, as the pages write a number of shares. */
const group = (digits: string): string => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
