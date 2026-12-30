/**
 * What the screens say about lending pools, worked out from what the server read and from the signed bytes. No look,
 * no requests. An amount that was not read is said as not read, never as 0.
 */
import type { AssetPoolFacts, AssetTermsDto, AssetTermsView, ProposeAssetTermsRequest } from "@sync-stellar/schemas";
import { grouped } from "../../../lib/amount.ts";
import type { AssetParams } from "../../../lib/asset-groups-params.ts";
import { agentDaysLeft, writtenWords, type Edited } from "../../../lib/asset-groups-rules.ts";
import { reviewedPools } from "../../../lib/asset-groups-terms.ts";
import type { Coin } from "../../../lib/asset-groups.ts";
import { shortAddress } from "../../../lib/payments.ts";
import type { Change } from "../decisions-tab/plain.ts";
import { partPercent, type Money, type Move, type Node } from "../money.tsx";

/**
 * The one place the pool screens get a coin's shown name from, for a coin the server names or a slot of the signed
 * rules. A euro group holds its euros where another holds USDC.
 */
export const coinName = (coin: string | number, mode?: string): string => {
  const name = typeof coin === "number" ? ["USDC", "XLM"][coin]! : coin;
  return mode === "EURC_ONLY" && name === "USDC" ? "EURC" : name;
};
export const poolName = (pool: string): string => reviewedPools().find((p) => p.pool === pool)?.name ?? `Lending pool ${shortAddress(pool)}`;
/** The drawings' shorter names, for the map's labels only. Cards, the signing sheet and what is read aloud say the whole name. */
const SHORT: Record<string, string> = { "Blend lending pool": "Blend pool", "Second Blend lending pool": "Second Blend pool", "Sync's own test pool": "Sync test pool" };
const mapName = (pool: string): string => SHORT[poolName(pool)] ?? poolName(pool);
export const poolWarnings = (pool: string): readonly string[] => reviewedPools().find((p) => p.pool === pool)?.warnings ?? [];

const joined = (all: readonly string[]): string =>
  all.length > 1 ? `${all.slice(0, -1).join(", ")} and ${all.at(-1)}` : all[0] ?? "";

/* ---- the map ---- */

export interface MapInput {
  money: Money; facts: AssetPoolFacts | null; terms: AssetTermsView | null; groupId: string; now: number;
  /** The group's mode, for the names of its coins. */
  mode?: string;
}

const RATES = "Lending rates change. Money in a pool can lose value.";

/** The pools the rules to come would lend to and the rules in force do not, each as a dashed place. */
function proposed({ terms, groupId, now, mode }: MapInput): Move[] {
  const { active, proposal } = terms ?? { active: null, proposal: null };
  if (!active || !proposal || Date.parse(proposal.approvalDeadline) <= now) return [];
  const waiting = proposal.members.filter((m) => !m.approved).length;
  const text = waiting ? `Waiting for ${waiting}` : "All signed";
  return proposal.pools.filter((p) => !active.pools.some((o) => o.pool === p.pool && o.asset === p.asset)).map((p) => ({
    key: `proposed-${p.pool}-${p.asset}`, title: mapName(p.pool), text, developer: false, href: `#/g/${groupId}/decisions`,
    spoken: `Proposed, not yet done: lend ${coinName(p.asset, mode)} to ${poolName(p.pool)}. ${text}`,
  }));
}

/**
 * The map with each lending pool in a place of its own. Each pool was read on its own: one that did not answer keeps
 * its place, says so, and is left out of the figure in the middle. Without that reading the map stays as it was.
 */
export function withPools(input: MapInput): Money {
  const { money, facts, terms, groupId, mode } = input;
  const moves = proposed(input);
  const waiting = moves.length ? [{ key: "signing", content: "Members are signing new rules." }] : [];
  const added = (m: Money): Money => (moves.length
    ? { ...m, moves: [...m.moves, ...moves], allMoves: [...m.allMoves, ...moves], quiet: [...m.quiet, ...waiting] } : m);
  // With no one ledger behind it, the reading says nothing about any pool.
  if (!facts || facts.time === null || money.status === "loading") return added(money);

  const signed = terms?.active?.pools ?? [];
  const listed = (coin: Coin) => [...new Set([
    ...signed.filter((p) => p.asset === coin).map((p) => p.pool),
    ...facts.pools.filter((p) => p.asset === coin).map((p) => p.pool),
  ])];
  if (!facts.coins.some((c) => listed(c.asset).length)) return added(money);
  const unread = facts.pools.filter((p) => p.positionAtoms === null);
  // Where the balances could not be read at all, only a pool that did not answer is a reason to draw from this reading.
  if (money.status !== "ready" && !unread.length) return added(money);

  const href = `#/g/${groupId}/vault`;
  const totals = new Map<Coin, bigint>();
  const places: Node[] = [];
  for (const { asset: coin, cashAtoms, reservedExitAtoms } of facts.coins) {
    const pools = listed(coin).map((pool) => {
      const read = facts.pools.find((p) => p.pool === pool && p.asset === coin);
      // A pool in the rules that the vault holds nothing in is read by the vault's own books: it holds 0.
      return { pool, atoms: read ? (read.positionAtoms === null ? null : BigInt(read.positionAtoms)) : 0n };
    });
    const cash = unread.length || money.status !== "ready" ? BigInt(cashAtoms) : null;
    const before = money.places.find((p) => p.key === `${coin}-cash`);
    const cashAtomsShown = cash ?? before?.atoms ?? BigInt(cashAtoms);
    const total = pools.reduce((sum, p) => sum + (p.atoms ?? 0n), cashAtomsShown);
    totals.set(coin, total);
    const shown = coinName(coin, mode);
    const amount = (atoms: bigint | string) => `${grouped(atoms)} ${shown}`;
    const node = (key: string, name: string, said: string, atoms: bigint | null, note: string | null, idle: boolean): Node => ({
      key, name, atoms, figure: atoms === null ? "Not read" : grouped(atoms), sub: shown, note, developer: false, idle, href,
      go: "Open Money", spoken: atoms === null ? `${said}: not read` : `${said}: ${amount(atoms)}${note ? `. ${note}` : ""}`,
      share: atoms !== null && total > 0n ? partPercent(atoms, total) : null, yours: null, rate: null,
      weight: atoms !== null && total > 0n ? Number((atoms * 1000n) / total) / 1000 : 0,
    });
    const set = reservedExitAtoms === "0" ? null : `Of which set aside for withdrawals: ${amount(reservedExitAtoms)}`;
    places.push(before && cash === null ? before : node(`${coin}-cash`, `${shown} cash`, `${shown} cash`, cashAtomsShown, set, true));
    for (const p of pools) places.push(node(`${coin}-pool-${p.pool}`, mapName(p.pool), poolName(p.pool), p.atoms, null, false));
  }

  const quiet = [...money.quiet, { key: "rates", content: RATES }];
  if (!unread.length) return added({ ...money, places, quiet });

  const figures = [...totals].map(([coin, total]) => ({ figure: grouped(total), unit: `${coinName(coin, mode)} in the group` }));
  const short = [...new Set(unread.map((p) => p.asset))].map((c) => (totals.size > 1 ? `${grouped(totals.get(c)!)} ${coinName(c, mode)}` : grouped(totals.get(c)!)));
  const said = unread.length === 1
    ? `One pool didn't answer. It isn't in the ${joined(short)}.`
    : `${unread.length} pools didn't answer. They aren't in the ${joined(short)}.`;
  return added({
    // The vault's own estimate of the whole counts the pool that was not read: two totals side by side would mislead.
    ...money, status: "ready", places, quiet: quiet.filter((l) => l.key !== "value"), figures, spoken: `${figures.map((f) => `${f.figure} ${f.unit}`).join(", ")}. ${said}`,
    serious: [{ key: "unread-pool", content: said }, ...money.serious.filter((l) => l.key !== "balances")],
  });
}

/* ---- rules that add a pool ---- */

export interface PoolChange {
  title: string;
  /** Every pool the new rules lend to, by name. */
  pools: string;
  before: number;
  after: number;
  added: readonly { pool: string; name: string; warnings: readonly string[] }[];
  /** The most of each coin in each pool, with what it was where the rules in force named it. */
  most: readonly string[];
  /** The rows of the signing sheet. */
  facts: [string, string][];
}

const POOL_ONLY = new Set(["Lend to a new pool", "Lend more in pool", "Lend less in pool"]);
const share = (bps: number) => `${bps / 100}%`;

/**
 * The card for new rules whose only news is lending to one more pool, read from the two signed sets of rules. Null as
 * soon as anything else changes too: then the ordinary card lists every change.
 */
export function poolChange(before: AssetParams, after: AssetParams, found: readonly Change[]): PoolChange | null {
  const key = (p: AssetParams["pools"][number]) => `${p.pool} ${p.asset}`;
  const added = [...new Set(after.pools.filter((p) => !before.pools.some((o) => key(o) === key(p))).map((p) => p.pool))];
  const removed = before.pools.some((o) => !after.pools.some((p) => key(o) === key(p)));
  if (!added.length || removed || !found.every((c) => c.renewal || POOL_ONLY.has(c.title))) return null;
  const names = [...new Set(after.pools.map((p) => poolName(p.pool)))];
  const count = (p: AssetParams) => new Set(p.pools.map((r) => r.pool)).size;
  const most = after.pools.map((p) => {
    const old = before.pools.find((o) => key(o) === key(p));
    const was = old && old.maxExposureBps !== p.maxExposureBps ? `, was ${share(old.maxExposureBps)}` : "";
    return `At most ${share(p.maxExposureBps)} of the ${coinName(p.asset, after.mode)} in ${poolName(p.pool)}${was}`;
  });
  return {
    title: count(before) === 1 && count(after) === 2 ? "Add a second lending pool" : "Add a lending pool",
    pools: joined(names), before: count(before), after: count(after),
    added: added.map((pool) => ({ pool, name: poolName(pool), warnings: poolWarnings(pool) })),
    most,
    facts: [["Change", `Add ${joined(added.map(poolName))}`], ["Money moving now", "None"]],
  };
}

/* ---- asking for it ---- */

/** The server's draft as the form would hold it: everything stays as signed but the pools. */
export function splitEdited(draft: ProposeAssetTermsRequest, from: AssetTermsDto, now: number): Edited {
  const left = agentDaysLeft(from, now);
  const words = writtenWords(from.termsText);
  return {
    limits: from.limits, pools: draft.pools, payee: from.expensePayee, periodSeconds: from.periodSeconds, price: from.price,
    ...(left ? { agentExpiresDays: left } : {}), ...(words === undefined ? {} : { termsText: words }),
  };
}

export const draftAdds = (draft: ProposeAssetTermsRequest, from: AssetTermsDto): string[] =>
  [...new Set(draft.pools.filter((p) => !from.pools.some((o) => o.pool === p.pool && o.asset === p.asset)).map((p) => p.pool))];
