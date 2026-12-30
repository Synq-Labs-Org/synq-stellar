/**
 * What is true of a group now, from one reading of it and from our own records. Pure: no database, no network. Unknown
 * is a third answer: it opens nothing, closes nothing and is never taken for "fine".
 */
import type { AssetGroup } from "@sync-stellar/asset-groups";
import { REVIEWED_COINS } from "@sync-stellar/schemas";
import type { GroupReading, PoolNow, WatchKind } from "./types.ts";

export type Said = "TRUE" | "FALSE" | "UNKNOWN";
export type Facts = Record<string, unknown>;

export interface Seen {
  readonly kind: WatchKind;
  readonly subject: string;
  readonly said: Said;
  /** How many readings, apart in time, it takes before anything is said. */
  readonly needs: 1 | 2;
  /** The moment this was read at, in seconds: the chain's close time, or ours where only our records were read. */
  readonly mark: number;
  /** When it was first seen, where one reading already holds more than one moment. */
  readonly since?: number;
  /** What the card that opens it says, and what is remembered to end it with. */
  open?(): { facts: Facts; card: Record<string, unknown> };
  /** What the card that ends it says, given what was remembered. */
  over?(facts: Facts): Record<string, unknown>;
}

export const DAY = 86_400;
export const iso = (secs: number): string => new Date(secs * 1000).toISOString();
/** `euro`: the group's first coin slot holds EURC, not USDC. */
export const coinName = (asset: number, euro: boolean) => (asset === 1 ? "XLM" as const : euro ? "EURC" as const : "USDC" as const);
export const coinsOf = (mode: AssetGroup["mode"]): number[] => (mode === "MIXED" ? [0, 1] : mode === "XLM_ONLY" ? [1] : [0]);
/** Rules that are in force: there are some and their time has not passed. */
const inForce = (reading: GroupReading) => (reading.active && reading.closeSecs < reading.active.expiresAt ? reading.active : null);

export function cashLow(mode: AssetGroup["mode"], reading: GroupReading): Seen[] {
  const rules = inForce(reading);
  return coinsOf(mode).map((asset): Seen => {
    const coin = coinName(asset, mode === "EURC_ONLY");
    const base = { kind: "CASH_LOW" as const, subject: coin, needs: 2 as const, mark: reading.closeSecs };
    if (!rules) return { ...base, said: "FALSE", over: (facts) => ({ ...facts, over: "NO_RULES" }) };
    const spare = reading.free[asset]! - reading.earmarked[asset]!;
    const cash = spare > 0n ? spare : 0n;
    const need = (reading.held[asset]! * BigInt(rules.reserveBps[asset]!) + 9999n) / 10_000n;
    const figures = { coin, cashAtoms: String(cash), neededAtoms: String(need) };
    // A hair under is rounding and prices moving, not news. Between the two, nothing changes either way.
    const said: Said = need > 0n && cash < need - need / 100n ? "TRUE" : cash >= need ? "FALSE" : "UNKNOWN";
    return { ...base, said, open: () => ({ facts: figures, card: figures }), over: () => figures };
  });
}

export interface EndDate { readonly subject: string; readonly what: "RULES" | "AGENT"; readonly end: number; readonly stage: number | null }

/** The end dates that count now. The stage is how near each is: 14, 3 or 1 days away, 0 once passed. */
export function endDates(reading: GroupReading): EndDate[] {
  const rules = reading.active;
  if (!rules) return [];
  const dated = [{ what: "RULES" as const, end: rules.expiresAt }];
  const agent = !rules.agentRevoked && rules.agentExpiresAt < rules.expiresAt ? [{ what: "AGENT" as const, end: rules.agentExpiresAt }] : [];
  return [...dated, ...agent].map(({ what, end }) => {
    const left = end - reading.closeSecs;
    return { subject: `${what}:${end}`, what, end, stage: left <= 0 ? 0 : left <= DAY ? 1 : left <= 3 * DAY ? 3 : left <= 14 * DAY ? 14 : null };
  });
}
export const STAGES = { 14: "DAYS_14", 3: "DAYS_3", 1: "DAY_1", 0: "ENDED" } as const;

export function refused(count: number, since: number | null, now: number, agentWorking: boolean): Seen {
  return {
    kind: "AGENT_REFUSED", subject: "", needs: 2, mark: now,
    // Nothing refused while the agent is not running says nothing about whether it would be.
    said: count >= 3 ? "TRUE" : count === 0 && agentWorking ? "FALSE" : "UNKNOWN",
    open: () => ({ facts: { times: count, first: since }, card: { times: count } }),
    over: () => ({ times: 0 }),
  };
}

export function proposal(reading: GroupReading, open: Facts | null): Seen {
  const at = reading.closeSecs;
  const waiting = reading.proposal && reading.proposal.hash !== reading.active?.hash ? reading.proposal : null;
  const rulesNow = inForce(reading) ? "IN_FORCE" as const : "NONE" as const;
  const base = { kind: "PROPOSAL_WAITING" as const, subject: "", mark: at };
  if (open) {
    const same = waiting && waiting.hash === open.hash && waiting.deadline > at;
    const over = reading.active?.hash === open.hash ? "ACTIVE" : at >= Number(open.deadlineSecs) ? "EXPIRED" : "GONE";
    return { ...base, needs: 2, said: same ? "UNKNOWN" : "FALSE", over: () => ({ deadline: iso(Number(open.deadlineSecs)), rulesNow: open.rulesNow, over }) };
  }
  const near = waiting !== null && waiting.deadline > at && waiting.deadline - at <= DAY;
  return {
    ...base, needs: 2, said: near ? "TRUE" : "FALSE",
    open: () => ({
      facts: { hash: waiting!.hash, deadlineSecs: waiting!.deadline, rulesNow },
      card: { deadline: iso(waiting!.deadline), rulesNow },
    }),
  };
}

/** Which pools and coins concern a group: it has money there, or its rules in force name it. */
export interface Exposure { readonly pool: string; readonly asset: number; readonly part: bigint | null }
export function exposureOf(reading: GroupReading): Exposure[] {
  const found = new Map<string, Exposure>();
  for (const p of inForce(reading)?.pools ?? []) found.set(`${p.pool}:${p.asset}`, { pool: p.pool, asset: p.asset, part: 0n });
  for (const p of reading.positions) if (p.part === null || p.part > 0n) found.set(`${p.pool}:${p.asset}`, p);
  return [...found.values()].sort((a, b) => a.pool.localeCompare(b.pool) || a.asset - b.asset);
}

/** One row of the recorder. */
export interface PoolRow {
  readonly codeHash: string; readonly status: number | null; readonly enabled: boolean | null; readonly utilBps: number | null;
  readonly freeAtoms: bigint | null; readonly backstopOk: boolean | null; readonly observedSecs: number;
}
export interface PoolSight {
  readonly pool: string;
  /** The code this build reviewed for the pool. */
  readonly reviewedCode: string;
  /** The two newest rows of each coin address, newest first, or null when they are not both recent. */
  rows(coin: string): readonly [PoolRow, PoolRow] | null;
  /** The pool asked by the API itself, once a round. Null when that cannot be read. */
  confirm(): Promise<PoolNow | null>;
}

const both = (rows: readonly (readonly [PoolRow, PoolRow])[], test: (row: PoolRow) => boolean) => rows.every(([a, b]) => test(a) && test(b));
const stoppedStatus = (status: number | null) => status !== null && status >= 2;
const whyStopped = (status: number) => (status <= 3 ? "ON_ICE" as const : status <= 5 ? "FROZEN" as const : "NOT_OPEN" as const);

/**
 * What one pool shows a group that has money in it or names it. `parts` says how much is there, with null for a figure
 * that could not be read now.
 */
export async function poolSeen(
  sight: PoolSight, parts: readonly { asset: number; token: string; part: bigint | null }[],
): Promise<Seen[]> {
  const nameOf = (p: { asset: number; token: string }) => coinName(p.asset, p.token === REVIEWED_COINS.EURC.contract);
  const coins = parts.map((p) => ({ coin: nameOf(p), partAtoms: p.part === null ? null : String(p.part) }));
  const all = parts.map((p) => sight.rows(p.token));
  const known = all.every((r) => r !== null) ? all as (readonly [PoolRow, PoolRow])[] : null;
  const mark = Math.min(...all.map((r) => r?.[0].observedSecs ?? Number.MAX_SAFE_INTEGER));
  const seen: Seen[] = [];
  const pool = sight.pool;
  const since = Math.min(...all.map((r) => r?.[1].observedSecs ?? Number.MAX_SAFE_INTEGER));
  const card = (kind: WatchKind, subject: string, said: Said, facts: Facts): Seen =>
    ({ kind, subject, said, needs: 1, mark, since, open: () => ({ facts: { ...facts, pool }, card: facts }), over: () => facts });

  if (!known) return (["POOL_STOPPED", "BACKSTOP_SHORT", "POOL_CODE"] as const).map((kind) => card(kind, pool, "UNKNOWN", {}))
    .concat(parts.flatMap((p) => (["LENT_OUT", "FREE_LOW"] as const).map((kind) => card(kind, `${pool}:${nameOf(p)}`, "UNKNOWN", {}))));

  // Stopped, and code changed: the recorder says it, and the API's own reading has to say it too.
  const bad = both(known, (r) => stoppedStatus(r.status));
  const off = parts.filter((_, i) => both([known[i]!], (r) => r.enabled === false));
  const open = both(known, (r) => r.status !== null && r.status <= 1 && r.enabled === true);
  let stopped: Said = bad || off.length ? "TRUE" : open ? "FALSE" : "UNKNOWN";
  let why: "ON_ICE" | "FROZEN" | "NOT_OPEN" | "COIN_OFF" = bad ? whyStopped(known[0]![0].status!) : "COIN_OFF";
  if (stopped !== "UNKNOWN") {
    const now = await sight.confirm();
    const agrees = now !== null && now.status !== null && (stopped === "FALSE"
      ? now.status <= 1 && parts.every((p) => now.enabled[p.token] === true)
      : bad ? stoppedStatus(now.status) : off.every((p) => now.enabled[p.token] === false));
    if (!agrees) stopped = "UNKNOWN";
    else if (bad) why = whyStopped(now.status!);
  }
  const named = bad || !off.length ? coins : coins.filter((c) => off.some((p) => nameOf(p) === c.coin));
  seen.push(card("POOL_STOPPED", pool, stopped, { why, coins: named }));

  const short: Said = both(known, (r) => r.backstopOk === false) ? "TRUE" : both(known, (r) => r.backstopOk === true) ? "FALSE" : "UNKNOWN";
  seen.push(card("BACKSTOP_SHORT", pool, short, { coins }));

  let changed: Said = both(known, (r) => r.codeHash !== sight.reviewedCode) ? "TRUE"
    : both(known, (r) => r.codeHash === sight.reviewedCode) ? "FALSE" : "UNKNOWN";
  if (changed !== "UNKNOWN") {
    const now = await sight.confirm();
    if (now === null || (now.codeHash !== sight.reviewedCode) !== (changed === "TRUE")) changed = "UNKNOWN";
  }
  seen.push(card("POOL_CODE", pool, changed, {}));

  parts.forEach((p, i) => {
    const rows = [known[i]!];
    const coin = nameOf(p);
    const subject = `${pool}:${coin}`;
    const usedBps = known[i]![0].utilBps;
    // "Taking it out may have to wait" is nothing to say to a group with nothing there.
    const lent: Said = both(rows, (r) => r.utilBps !== null && r.utilBps > 9500) ? (p.part === 0n ? "UNKNOWN" : "TRUE")
      : both(rows, (r) => r.utilBps !== null && r.utilBps <= 9000) ? "FALSE" : "UNKNOWN";
    seen.push(card("LENT_OUT", subject, lent, { coin, partAtoms: coins[i]!.partAtoms, usedBps: usedBps ?? 0 }));
    const part = p.part;
    const free = known[i]![0].freeAtoms;
    // Under a tenth of the group's part is low; it is over at a fifth, so it does not flicker about the line.
    const low: Said = part === null ? "UNKNOWN" : part === 0n ? "FALSE"
      : both(rows, (r) => r.freeAtoms !== null && r.freeAtoms * 10n < part) ? "TRUE"
        : both(rows, (r) => r.freeAtoms !== null && r.freeAtoms * 5n >= part) ? "FALSE" : "UNKNOWN";
    seen.push(card("FREE_LOW", subject, low, { coin, partAtoms: String(part ?? 0n), freeAtoms: String(free ?? 0n) }));
  });
  return seen;
}
