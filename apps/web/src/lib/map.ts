/**
 * What the money map may draw, from what the server read. Every amount is an integer of atoms or null for "not known";
 * a ribbon is drawn only where the parts add up to the pool's own figure.
 */
import type { Proposal, Strategies, VaultShares, VaultView } from "@sync-stellar/schemas";
import type { Member } from "../types.ts";
import { grouped, usdc } from "./amount.ts";
import { memberColours } from "./colours.ts";

export interface Source { key: string; name: string; atoms: bigint | null; colour: number }
export interface Place { key: string; name: string; note: string | null; atoms: bigint | null; developer: boolean; to: "vault" | "strategies" }
export interface Proposed { key: string; title: string; atoms: bigint; developer: boolean; inbound: boolean }
export interface MoneyMap {
  /** The pool's figure; null when it is not known. */
  pool: bigint | null;
  checkedAt: string | null;
  sources: Source[];
  places: Place[];
  proposed: Proposed[];
  /** Whether the ribbons on each side may be drawn to scale. */
  drawSources: boolean;
  drawPlaces: boolean;
  /** Said in the map, in words. */
  notes: string[];
  empty: boolean;
}

export interface MapInput {
  me: string;
  members: readonly Member[];
  vault: VaultView | null;
  /** The code of the refusal, when the vault view was refused. */
  vaultError: string | null;
  shares: VaultShares | null;
  holdings: Strategies | null;
  proposal: Proposal | null;
  /** From the active mandate, when there is one. */
  minLiquidBps: number | null;
}

/** Parts are read a moment apart and interest accrues between ledgers: a difference within this is the same figure. */
const close = (a: bigint, b: bigint): boolean => {
  const gap = a > b ? a - b : b - a;
  const whole = a > b ? a : b;
  return gap <= 1000n + whole / 10_000n;
};

const ACTION: Record<Proposal["moves"][number]["action"], [string, boolean]> = {
  SUPPLY: ["Lend to", false], ENTER: ["Enter", false], SUPPLY_COLLATERAL: ["Post collateral to", false],
  WITHDRAW: ["Withdraw from", true], EXIT: ["Exit", true], WITHDRAW_COLLATERAL: ["Take collateral from", true],
  BORROW: ["Borrow from", true], REPAY: ["Repay to", false],
};

export function moneyMap({ me, members, vault, vaultError, shares, holdings, proposal, minLiquidBps }: MapInput): MoneyMap {
  const notes: string[] = [];
  const confirmed = vault?.confirmed ?? null;
  const trusted = !vault || vault.quality === "OK";
  if (vault && vault.quality !== "OK") notes.push(`Data quality: ${vault.quality}. Do not rely on these values.`);
  if (vaultError === "MEMBER_ACCOUNT_MISSING") notes.push("You have no account on Stellar testnet yet, so your own share is not read.");

  // The vault screen's figure. A member without an account is refused it, and reads the same figure from the holdings.
  const nav = confirmed?.navAtoms ?? (vaultError === "MEMBER_ACCOUNT_MISSING" ? holdings?.totalAtoms ?? null : null);
  const pool = trusted && nav !== null ? BigInt(nav) : null;
  if (pool === null && trusted) notes.push("The pool's value cannot be read right now, so no amounts are drawn to scale.");

  // Members: you first, then as the group lists them.
  const ordered = [...members].sort((a, b) => Number(b.userId === me) - Number(a.userId === me));
  const colours = memberColours(members, me);
  const name = (m: Member): string => (m.userId === me ? "You" : m.displayName);
  const total = shares?.totalShares ?? null;
  const held = new Map(shares?.members.map((m) => [m.userId, BigInt(m.shares)]));
  const value = (part: bigint, of: bigint): bigint | null => (pool === null ? null : of === 0n ? 0n : (part * pool) / of);
  let sources: Source[];
  let sourcesAgree = false;

  if (shares && total !== null && ordered.every((m) => held.has(m.userId))) {
    const all = BigInt(total);
    const listed = ordered.reduce((sum, m) => sum + held.get(m.userId)!, 0n);
    const moved = confirmed !== null && confirmed.totalShares !== total;
    sourcesAgree = !moved && listed <= all && !(all === 0n && pool !== null && pool > 0n);
    sources = ordered.map((m) => ({ key: m.userId, name: name(m), atoms: sourcesAgree ? value(held.get(m.userId)!, all) : null, colour: colours.get(m.userId)! }));
    if (sourcesAgree && all > listed) sources.push({ key: "other", name: "Not a current member", atoms: value(all - listed, all), colour: 3 });
    if (!sourcesAgree) notes.push("The members' shares do not add up to the pool's figure just now, so no share is shown.");
  } else if (confirmed && BigInt(confirmed.totalShares) >= BigInt(confirmed.myShares)) {
    // Only your own share is known, and what is left is everyone else's together.
    const all = BigInt(confirmed.totalShares);
    const mine = BigInt(confirmed.myShares);
    sourcesAgree = pool !== null;
    sources = [{ key: me, name: "You", atoms: value(mine, all), colour: 0 }];
    if (ordered.length > 1 || all > mine) sources.push({ key: "other", name: "Everyone else", atoms: value(all - mine, all), colour: 1 });
    notes.push("Each member's own share could not be read, so the others are shown together.");
  } else {
    sources = ordered.map((m) => ({ key: m.userId, name: name(m), atoms: null, colour: colours.get(m.userId)! }));
    if (pool !== null) notes.push("The members' shares cannot be read right now.");
  }

  // Where it is held.
  const places: Place[] = [];
  let placesAgree = false;
  const reserved = confirmed && BigInt(confirmed.reservedExitAtoms) > 0n ? `${usdc(confirmed.reservedExitAtoms)} reserved for exits` : null;
  const atLeast = minLiquidBps === null ? null : `At least ${minLiquidBps / 100}% stays liquid, as the mandate says`;
  const idleNote = [atLeast, reserved].filter(Boolean).join(". ") || null;
  if (holdings) {
    places.push({ key: "idle", name: "Idle cash", note: idleNote, atoms: holdings.idleAtoms === null ? null : BigInt(holdings.idleAtoms), developer: false, to: "vault" });
    for (const h of holdings.holdings) {
      const twin = holdings.holdings.filter((o) => o.name === h.name).length > 1;
      places.push({
        key: h.id, name: twin ? `${h.name} ${h.contract.slice(0, 4)}…${h.contract.slice(-4)}` : h.name,
        note: h.kind === "FIXED" ? "Fixed to maturity" : h.kind === "SPOT" ? "A token, no yield" : h.kind === "UNKNOWN" ? "Unrecognised" : null,
        atoms: h.valueAtoms === null ? null : BigInt(h.valueAtoms), developer: h.developerLiquidity, to: "strategies",
      });
    }
    const debt = holdings.debtAtoms === null ? null : BigInt(holdings.debtAtoms);
    if (holdings.withdrawalsBlocked) notes.push("Normal withdrawals are blocked while the vault cannot value what it holds or owes.");
    if (places.some((p) => p.atoms === null)) notes.push("Some of what is held has no value right now, so the places are not drawn to scale.");
    else if (debt === null) notes.push("What the vault owes could not be read, so the places are not drawn to scale.");
    else if (debt > 0n || holdings.debts.length > 0) {
      notes.push(`The vault owes ${usdc(debt)}, already taken off the pool's figure, so the places add up to more than the pool.`);
    } else if (holdings.totalAtoms === null || pool === null || !close(places.reduce((sum, p) => sum + p.atoms!, 0n), pool)) {
      if (pool !== null) notes.push("The places do not add up to the pool's figure just now, so they are not drawn to scale.");
    } else placesAgree = true;
  } else if (confirmed) {
    places.push({ key: "idle", name: "Idle cash", note: idleNote, atoms: BigInt(confirmed.liquidAtoms), developer: false, to: "vault" });
    notes.push("What is lent or invested cannot be read right now.");
  }

  const proposed: Proposed[] = (proposal?.moves ?? []).map((m, i) => {
    const [verb, inbound] = ACTION[m.action];
    const known = holdings?.holdings.find((h) => h.contract === m.pool)?.name ?? m.strategy.replace(/ C[A-Z2-7]{55}$/, "");
    return { key: `${i}:${m.pool}`, title: `${verb} ${known}`, atoms: BigInt(m.amountAtoms), developer: m.developerLiquidity, inbound };
  });

  return {
    pool, checkedAt: confirmed?.observedAt ?? null, sources, places, proposed, notes,
    drawSources: sourcesAgree && pool !== null && pool > 0n,
    drawPlaces: placesAgree && pool !== null && pool > 0n,
    empty: pool === 0n && total === "0",
  };
}

/** For reading at a glance: every digit, never rounded, with at least two decimals so that round figures line up. */
export function brief(atoms: bigint): string {
  const [whole = "0", fraction = ""] = grouped(atoms).split(".");
  return `${whole}.${fraction.padEnd(2, "0")}`;
}
