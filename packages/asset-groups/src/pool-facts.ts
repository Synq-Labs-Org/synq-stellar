/**
 * What a lending pool pays the vault now. The one copy of the vault's `payable` outside the contract
 * (contracts/asset-vault/src/blend.rs), read by the agent's snapshot and by the screen that takes money out.
 */
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { addressVal } from "./chain.ts";
import { PINNED_POOL_CODE } from "./pinned.ts";

const SCALAR_12 = 1_000_000_000_000n;
const SCALAR_7 = 10_000_000n;

/** A pool's reserve of one coin, what the vault holds of it and the coin the pool has on hand. */
export interface ReserveFigures { bTokens: bigint; bRate: bigint; bSupply: bigint; dRate: bigint; dSupply: bigint; cash: bigint }

const least = (...all: bigint[]) => all.reduce((a, b) => (b < a ? b : a));
const atLeastNothing = (n: bigint) => (n > 0n ? n : 0n);

/** The vault's position in coin, rounded down. */
export const poolValue = (f: ReserveFigures): bigint => (f.bTokens * f.bRate) / SCALAR_12;

/** The coin the pool can let go of: its cash, and never what would take what it lent out to all it holds. */
export function poolFree(f: ReserveFigures): bigint {
  let free = f.bSupply;
  if (f.dSupply > 0n) {
    const up = (a: bigint, b: bigint, c: bigint) => (a * b + c - 1n) / c;
    const kept = up(up(up(f.dSupply, f.dRate, SCALAR_12), SCALAR_7, SCALAR_7 - 1n), SCALAR_12, f.bRate);
    free = atLeastNothing(free - kept);
  }
  return atLeastNothing(least(f.cash, (free * f.bRate) / SCALAR_12));
}

/** The most this pool pays the vault now. */
export const poolPayable = (f: ReserveFigures): bigint => atLeastNothing(least(poolFree(f), poolValue(f)));

/** What `shares` of `total` have in the pool, as the vault's exit reckons it. */
export const poolPart = (f: ReserveFigures, shares: bigint, total: bigint): bigint => (((f.bTokens * shares) / total) * f.bRate) / SCALAR_12;

/** Whether an exit with these shares gets its part out of this pool. */
export const poolCanPay = (f: ReserveFigures, shares: bigint, total: bigint): boolean => poolPart(f, shares, total) <= poolPayable(f);

const read = (client: ChainClient, contract: string, fn: string, args: Parameters<typeof readContract>[3] = []) =>
  readContract(client, contract, fn, args);

/** The figures and the ledger of every answer behind them. Null figures where an answer is not what a pool says. */
export async function readReserve(client: ChainClient, vault: string, pool: string, token: string):
Promise<{ figures: ReserveFigures | null; ledgers: number[] }> {
  const answers = await Promise.all([
    read(client, pool, "get_reserve", [addressVal(token)]),
    read(client, pool, "get_positions", [addressVal(vault)]),
    read(client, token, "balance", [addressVal(pool)]),
  ]);
  const [reserve, positions, cash] = answers.map((a) => a.value) as [
    { config?: { index?: unknown }; data?: Record<"b_rate" | "b_supply" | "d_rate" | "d_supply", unknown> } | undefined,
    { supply?: Record<string, unknown> } | undefined,
    unknown,
  ];
  const ledgers = answers.map((a) => a.ledger);
  const d = reserve?.data;
  const index = reserve?.config?.index;
  if (!d || typeof index !== "number" || !positions?.supply) return { figures: null, ledgers };
  const bTokens = positions.supply[String(index)] ?? 0n;
  const all = [bTokens, d.b_rate, d.b_supply, d.d_rate, d.d_supply, cash];
  if (!all.every((n) => typeof n === "bigint" && n >= 0n) || d.b_rate === 0n) return { figures: null, ledgers };
  const [held, bRate, bSupply, dRate, dSupply, hand] = all as bigint[];
  return { figures: { bTokens: held!, bRate: bRate!, bSupply: bSupply!, dRate: dRate!, dSupply: dSupply!, cash: hand! }, ledgers };
}

export type PoolVerdict = "CAN" | "CANNOT" | "NOT_KNOWN";
export interface PoolFact {
  pool: string; asset: 0 | 1; state: PoolVerdict;
  /** The group's whole position, the coin the pool can let go of now, and what these shares have in it. */
  positionAtoms: bigint | null; freeAtoms: bigint | null; partAtoms: bigint | null;
}
/**
 * The vault's own books and the group's pools come from storage that no pool is asked about, so that a pool which
 * stops answering can still be named and given up.
 */
export interface PoolFacts {
  ledger: number | null; time: number | null; totalShares: bigint;
  me: { shares: bigint; locked: bigint };
  /** USDC and XLM: the cash the vault would count now, and what of it is set aside for queued withdrawals. */
  cash: [bigint, bigint]; reserved: [bigint, bigint];
  pools: PoolFact[];
}

/** 0 to 5: active, on ice and frozen. Money comes out in all of them. 6 is a pool still being set up. */
const LAST_KNOWN_STATUS = 5;
/** Older than this and it is not "now". */
export const FRESH_SECONDS = 60;
const ATTEMPTS = 3;

async function readOne(client: ChainClient, vault: string, pool: string, token: string):
Promise<{ figures: ReserveFigures; ledgers: number[] } | null> {
  try {
    const [code, config, poolMaySend, vaultMayTake, reserve] = await Promise.all([
      readContractIdentity(client, pool),
      read(client, pool, "get_config"),
      read(client, token, "authorized", [addressVal(pool)]),
      read(client, token, "authorized", [addressVal(vault)]),
      readReserve(client, vault, pool, token),
    ]);
    const status = (config.value as { status?: unknown } | undefined)?.status;
    if (code.wasmHash !== PINNED_POOL_CODE || typeof status !== "number" || status < 0 || status > LAST_KNOWN_STATUS
      || poolMaySend.value !== true || vaultMayTake.value !== true || !reserve.figures) return null;
    return { figures: reserve.figures, ledgers: [code.ledger, config.ledger, poolMaySend.ledger, vaultMayTake.ledger, ...reserve.ledgers] };
  } catch {
    return null;
  }
}

const notKnown = (pool: string, asset: number): PoolFact =>
  ({ pool, asset: asset as 0 | 1, state: "NOT_KNOWN", positionAtoms: null, freeAtoms: null, partAtoms: null });

/**
 * Every pool the vault holds money in, judged for `shares` when they are given. All of one answer is of one ledger; if
 * the ledger will not hold still, or is not fresh, nothing is said to be able or unable to pay. Throws when the vault
 * itself cannot be read.
 */
export async function readPoolFacts(
  client: ChainClient, group: { addresses: { vault: string }; usdc: string; xlm: string },
  asked: { shares: bigint | null; member: string | null }, now: number,
): Promise<PoolFacts> {
  const { vault } = group.addresses;
  const { shares, member } = asked;
  const latest = async () => (await (await client.rpc()).getLatestLedger());
  for (let attempt = 1; ; attempt++) {
    const before = await latest();
    const [listed, book, ...rest] = await Promise.all([
      read(client, vault, "pools"),
      read(client, vault, "book"),
      read(client, group.usdc, "balance", [addressVal(vault)]),
      read(client, group.xlm, "balance", [addressVal(vault)]),
      ...(member ? [read(client, vault, "shares", [addressVal(member)]), read(client, vault, "locked", [addressVal(member)])] : []),
    ]);
    const open = (listed.value as { pool: string; asset: number }[] | null) ?? [];
    const found = await Promise.all(open.map((p) => readOne(client, vault, p.pool, p.asset === 0 ? group.usdc : group.xlm)));
    const after = await latest();
    const ledgers = new Set([listed, book, ...rest].map((a) => a.ledger).concat(found.flatMap((f) => f?.ledgers ?? [])));
    const [ledger] = ledgers;
    const at = ledgers.size === 1 ? [after, before].find((l) => l.sequence === ledger) : undefined;
    if (!at && attempt < ATTEMPTS) continue;

    const b = book.value as { free: [bigint, bigint]; earmarked: [bigint, bigint]; total_shares: bigint };
    const [usdc, xlm, mine = 0n, locked = 0n] = rest.map((a) => a.value as bigint);
    // As the vault counts its cash: never more than it holds, and an earmark that the cash no longer covers is off.
    const cash = [usdc!, xlm!].map((held, i) => least(b.free[i]!, atLeastNothing(held))) as [bigint, bigint];
    const reserved = cash.map((c, i) => (b.earmarked[i]! > c ? 0n : b.earmarked[i]!)) as [bigint, bigint];
    const total = b.total_shares;
    const time = at ? Number(at.closeTime) : null;
    const judged = time !== null && now - time <= FRESH_SECONDS && shares !== null && shares > 0n && shares <= total;
    return {
      ledger: at?.sequence ?? null, time, totalShares: total, me: { shares: mine, locked }, cash, reserved,
      pools: open.map(({ pool, asset }, i): PoolFact => {
        const f = found[i]?.figures;
        // Without one ledger, or with an old one, not even an amount is said.
        if (!f || time === null || now - time > FRESH_SECONDS) return notKnown(pool, asset);
        return {
          pool, asset: asset as 0 | 1, state: !judged ? "NOT_KNOWN" : poolCanPay(f, shares, total) ? "CAN" : "CANNOT",
          positionAtoms: poolValue(f), freeAtoms: poolFree(f), partAtoms: judged ? poolPart(f, shares, total) : null,
        };
      }),
    };
  }
}
