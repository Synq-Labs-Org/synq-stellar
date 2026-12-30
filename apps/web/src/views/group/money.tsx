/**
 * What a group's page shows of its money, from what the server read: the orb's figure, the places of the orbit, each
 * member's share and every warning. Two kinds of group answer the same shape. Nothing here computes a new amount but
 * a part of one that is already known, and what is not known is said as not known.
 */
import type { ReactNode } from "react";
import type { AssetBalances, AssetGroupDto } from "@sync-stellar/schemas";
import { api } from "../../lib/api.ts";
import { percent as ratePercent, usdc } from "../../lib/amount.ts";
import { coinAmount, coinsOf, partOf, shareCount, type Coin, type Mode } from "../../lib/asset-groups.ts";
import { assetApi } from "../../lib/asset-groups-api.ts";
import { grouped } from "../../lib/amount.ts";
import { useResource } from "../../lib/hooks.ts";
import { brief, moneyMap, type MoneyMap, type Source } from "../../lib/map.ts";
import { codeOf, explain } from "../../lib/messages.ts";
import { dateTime } from "../../lib/network.ts";
import { choosePlaces, MAX_PROPOSALS, placeLooks } from "../../lib/orbit.ts";
import { transactionStatus } from "../../lib/status.ts";
import type { Member } from "../../types.ts";
import { StatusTag } from "../../ui/components.tsx";
import { groupLook } from "../../lib/group-look.ts";
import type { OrbLook } from "../../ui/Orb.tsx";
import { ExampleNotice } from "../../ui/PayParts.tsx";
import { DataClass } from "../../ui/strategies/parts.tsx";
import { AssetFailure, bothCoins } from "../asset-groups/parts.tsx";
import { Value } from "../asset-groups/Value.tsx";
import { useSignedTerms } from "../asset-groups/RulesWords.tsx";

/** One place money is held. */
export interface Node {
  key: string;
  name: string;
  /** For sizing: atoms, or null when not known. */
  atoms: bigint | null;
  figure: string;
  /** A short line under the name, only when the server sent what it says. */
  sub: string | null;
  note: string | null;
  developer: boolean;
  idle: boolean;
  href: string;
  go: string;
  /** Said aloud for the place. */
  spoken: string;
  share: string | null;
  yours: string | null;
  rate: string | null;
  /** A "more" node opens a page and shows no card. */
  opens?: boolean;
  /** The place's orb, taken from the whole list before any are folded, so that it matches the strategies page. */
  look?: OrbLook;
  /** What a two-coin group counts each place as: its part of that coin. */
  weight?: number | null;
}

export interface Move { key: string; title: string; text: string; developer: boolean; href: string; spoken: string }
export interface Holder { key: string; name: string; part: string | null; amount: string | null; href: string; spoken: string }
export interface Line { key: string; content: ReactNode }

export interface Money {
  status: "loading" | "none" | "ready" | "unread";
  /** What a group that is not set up yet was made to hold: its coins stand in the orb. */
  holds?: Mode;
  /** The orb's figures; an empty list means no number at all, never a zero. */
  figures: { figure: string; unit: string }[];
  /** The orb's balance, said aloud. */
  spoken: string;
  places: Node[];
  moves: Move[];
  allMoves: Move[];
  holders: Holder[];
  /** Said at rest and in orbit: what must not be missed. */
  serious: Line[];
  /** Said in orbit (and pending ones at rest). */
  quiet: Line[];
  pending: Line[];
  /** For a group of USDC, XLM or both: the facts of the reader's share, in the overview's words. */
  facts: (readonly [string, string])[] | null;
  setUp: string | null;
}

export const EMPTY_MONEY: Money = {
  status: "loading", figures: [], spoken: "Reading the balance", places: [], moves: [], allMoves: [], holders: [],
  serious: [], quiet: [], pending: [], facts: null, setUp: null,
};

/** Refusals that mean a part is not there yet, which the page says in its own words. */
const EXPECTED = new Set(["CAPABILITY_UNAVAILABLE", "NOT_DEPLOYED", "MEMBER_ACCOUNT_MISSING"]);

/** A part of a whole, in whole percent; never 0% for something there. */
export function partPercent(part: bigint, whole: bigint): string {
  if (whole <= 0n) return "0%";
  const tenths = Number((part * 1000n) / whole);
  if (part > 0n && tenths < 10) return "less than 1%";
  return `${Math.round(tenths / 10)}%`;
}

const figureOf = (atoms: bigint | null): string => (atoms === null ? "Not known" : brief(atoms));
const spokenPlace = (name: string, atoms: bigint | null, note: string | null, developer: boolean, about = false): string =>
  `${name}: ${atoms === null ? "value not known" : `${about ? "about " : ""}${usdc(atoms)}`}${note ? `. ${note}` : ""}${developer ? ". Developer-controlled liquidity" : ""}`;

/** The money map's model in the orbit's shape. */
export function fromMap(model: MoneyMap, groupId: string, rates: ReadonlyMap<string, { bps: number; fixed: boolean }> = new Map()):
  Pick<Money, "figures" | "spoken" | "places" | "moves" | "allMoves" | "holders"> {
  const go = (to: "vault" | "strategies") => ({ href: `#/g/${groupId}/${to}`, go: to === "vault" ? "Open Money" : "Open Strategies" });
  const me = model.sources.find((s) => s.name === "You")?.atoms ?? null;
  const looks = placeLooks(model.places.map((p) => p.key), (key) => key === "idle", groupLook(groupId));
  const nodes: Node[] = model.places.map((p) => {
    const rate = rates.get(p.key);
    const rateWords = rate ? `${ratePercent(rate.bps)} a year${rate.fixed ? " if held to maturity" : ""}` : null;
    const drawn = model.drawPlaces && p.atoms !== null && model.pool !== null && model.pool > 0n;
    return {
      key: p.key, name: p.name, atoms: p.atoms, figure: figureOf(p.atoms), look: looks.get(p.key)!,
      sub: rateWords ? `About ${rateWords}` : p.key === "idle" ? null : p.note,
      note: p.note, developer: p.developer, idle: p.key === "idle", ...go(p.to),
      spoken: spokenPlace(p.name, p.atoms, p.note, p.developer),
      share: drawn ? partPercent(p.atoms!, model.pool!) : null,
      yours: drawn && model.drawSources && me !== null ? brief((p.atoms! * me) / model.pool!) : null,
      rate: rateWords,
    };
  });
  const { shown, rest, restAtoms } = choosePlaces(nodes);
  if (rest.length) {
    shown.push({
      key: "more", name: `${rest.length} more`, look: rest[0]!.look!, atoms: restAtoms, figure: figureOf(restAtoms), sub: null, note: null,
      developer: rest.some((p) => p.developer), idle: false, ...go("strategies"), opens: true,
      spoken: `${rest.length} more places: ${rest.map((p) => p.spoken).join(". ")}. Open Strategies`, share: null, yours: null, rate: null,
    });
  }
  const moves: Move[] = model.proposed.map((m) => ({
    key: m.key, title: `Proposed: ${m.title}`, text: `${brief(m.atoms)}, nothing has moved`, developer: m.developer, href: `#/g/${groupId}/moves`,
    spoken: `Proposed, not yet done: ${m.title}, ${usdc(m.atoms)}${m.developer ? ". Developer-controlled liquidity" : ""}`,
  }));
  const holders: Holder[] = model.sources.map((s: Source) => ({
    key: s.key, name: s.name, amount: s.atoms === null ? null : brief(s.atoms),
    part: model.drawSources && s.atoms !== null && model.pool !== null ? partPercent(s.atoms, model.pool) : null,
    href: `#/g/${groupId}/${s.key === "other" ? "vault" : "members"}`,
    spoken: `${s.name}: ${s.atoms === null ? "value not known" : `about ${usdc(s.atoms)}`}`,
  }));
  const figure = model.pool === null ? "Not available" : brief(model.pool);
  return {
    figures: [{ figure, unit: "USDC in the vault" }],
    spoken: model.pool === null ? "The amount in the vault is not available" : `${usdc(model.pool)} in the vault`,
    places: shown, moves: moves.slice(0, MAX_PROPOSALS), allMoves: moves, holders,
  };
}

/** A group whose money is one pool of USDC. `enabled` is false until the group is known to be of this kind. */
export function useVaultMoney(enabled: boolean, groupId: string, me: string, members: readonly Member[], revision: string): Money {
  const params = { id: groupId };
  const off = async () => null;
  const key = (name: string) => `${name}:${groupId}:${enabled}`;
  const vault = useResource(key("vault"), enabled ? (signal) => api("vault", { params, signal }) : off, enabled ? 15_000 : undefined, revision);
  const shares = useResource(key("shares"), enabled ? (signal) => api("vaultShares", { params, signal }) : off, enabled ? 30_000 : undefined, revision);
  const holdings = useResource(key("strategies"), enabled ? (signal) => api("strategies", { params, signal }) : off, enabled ? 30_000 : undefined, revision);
  const proposal = useResource(key("proposal"), enabled ? (signal) => api("proposal", { params, signal }) : off, enabled ? 30_000 : undefined, revision);
  const mandates = useResource(key("mandates"), enabled ? (signal) => api("listMandates", { params, signal }) : off, undefined, revision);

  const reads = [vault, shares, holdings];
  if (!enabled || reads.some((r) => r.loading && r.data === null && r.error === null)) return EMPTY_MONEY;
  if (reads.some((r) => r.error !== null && codeOf(r.error) === "NOT_DEPLOYED")) {
    return {
      ...EMPTY_MONEY, status: "none", spoken: "No pool yet", setUp: `#/g/${groupId}/mandate`,
      serious: [{ key: "none", content: "This group has no contracts yet, so there is no pool and nothing to map." }],
    };
  }

  const failed = reads.find((r) => r.error !== null && !EXPECTED.has(codeOf(r.error)));
  const active = mandates.data?.mandates.find((m) => m.state === "ACTIVE");
  const model = moneyMap({
    me, members, vault: vault.data, vaultError: vault.error === null ? null : codeOf(vault.error), shares: shares.data,
    holdings: holdings.data, proposal: proposal.data?.proposal ?? null, minLiquidBps: active?.params.minLiquidBps ?? null,
  });
  const rates = new Map((holdings.data?.holdings ?? []).flatMap((h) =>
    (h.rateBps === null ? [] : [[h.id, { bps: h.rateBps, fixed: h.kind === "FIXED" }] as const])));
  const evidence = [holdings.data?.evidence, vault.data?.evidence, shares.data?.evidence, proposal.data?.proposal?.evidence];
  const least = evidence.find((e) => e?.startsWith("LOCAL")) ?? evidence.find((e) => e);

  const serious: Line[] = model.notes.map((note) => ({ key: note, content: note }));
  if (failed) serious.unshift({ key: "failed", content: <>{explain(codeOf(failed.error))} <code>{codeOf(failed.error)}</code></> });
  const pending: Line[] = (vault.data?.pending ?? []).map((t, i) => ({
    key: `pending${i}`, content: <><StatusTag status={transactionStatus(t)} /> A vault operation is not yet in these figures.</>,
  }));
  const quiet: Line[] = [];
  if (model.empty) quiet.push({ key: "empty", content: "No money in the pool yet. A deposit starts it." });
  if (least) quiet.push({ key: "evidence", content: <DataClass evidence={least} /> });
  quiet.push({
    key: "checked", content: model.checkedAt
      ? `Last checked ${new Date(model.checkedAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`
      : "Time of reading not known",
  });
  return { ...fromMap(model, groupId, rates), status: "ready", serious, quiet, pending, facts: null, setUp: null };
}

/** The coins a group that is not set up yet was made to hold, each in its place in the orbit. With no contracts it holds nothing. */
export const placesToCome = (mode: Mode, groupId: string): Node[] => coinsOf(mode).map((c, _, all) => ({
  key: `${c}-cash`, name: c, atoms: null, figure: "0", sub: null, note: null, developer: false, idle: false,
  href: `#/g/${groupId}/vault`, go: "Open Money", spoken: `${c}: 0`, share: "0%", yours: null, rate: null, weight: 1 / all.length,
}));

const of = (balances: AssetBalances | null, coin: Coin) => balances?.assets.find((a) => a.asset === coin) ?? null;

/**
 * A group that holds USDC, XLM or both. Two coins are never added together. Only its maker can finish setting it up, so
 * `maker` is null for them and names them for everybody else.
 */
export function useAssetMoney(group: AssetGroupDto | null, groupId: string, now: number, maker: string | null): Money {
  const enabled = group !== null;
  const params = { id: groupId };
  const off = async () => null;
  const key = (name: string) => `${name}:${groupId}:${enabled}`;
  const balances = useResource(key("asset-balances"), enabled ? async (signal) => {
    const read = await assetApi("assetBalances", { params, signal });
    return { ...read, readAt: dateTime(Date.now()) };
  } : off, enabled ? 15_000 : undefined);
  const terms = useResource(key("asset-terms"), enabled ? (signal) => assetApi("assetTerms", { params, signal }) : off, enabled ? 15_000 : undefined);
  const signed = useSignedTerms(terms.data?.active ?? null);
  if (!group) return EMPTY_MONEY;
  const mode = group.mode as Mode;
  const coins = coinsOf(mode);
  const data = balances.data;
  const loading = balances.loading && !data && balances.error === null;
  const href = `#/g/${groupId}/vault`;

  const places: Node[] = data ? coins.flatMap((c) => {
    const a = of(data, c);
    if (!a) return [];
    const held = BigInt(a.heldAtoms);
    const node = (kind: "cash" | "pools", name: string, atoms: string, note: string | null): Node => {
      const value = BigInt(atoms);
      return {
        key: `${c}-${kind}`, name, atoms: value, figure: grouped(value), sub: c, note, developer: false, idle: kind === "cash", href, go: "Open Money",
        spoken: `${name}: ${coinAmount(value, c)}${note ? `. ${note}` : ""}`,
        share: held > 0n ? partPercent(value, held) : null, yours: null, rate: null,
        weight: held > 0n ? Number((value * 1000n) / held) / 1000 : 0,
      };
    };
    return [
      node("cash", `${c} cash`, a.cashAtoms, a.reservedExitAtoms === "0" ? null : `Of which set aside for withdrawals: ${coinAmount(a.reservedExitAtoms, c)}`),
      ...(a.inPoolsAtoms === "0" ? [] : [node("pools", `${c} in lending pools`, a.inPoolsAtoms, null)]),
    ];
  }) : [];

  const serious: Line[] = [];
  if (balances.error) serious.push({ key: "balances", content: <AssetFailure error={balances.error} what="Balances" /> });
  if (group.status !== "READY") {
    serious.push({ key: "setup", content: <>The group's contracts are still being set up. Money cannot be added until that is done. {maker === null ? <a href={href}>Continue setting up</a> : `${maker} is setting it up.`}</> });
  }
  const quiet: Line[] = [{ key: "example", content: <ExampleNotice /> }];
  if (data) quiet.push({ key: "value", content: <Value balances={data} readAt={data.readAt} terms={signed.params} now={now} /> });

  const mine = data ? BigInt(data.me.sharesAtoms) : null;
  const facts: (readonly [string, string])[] | null = data && mine !== null ? [
    ["Your shares", shareCount(mine)],
    ["Your part of the group", partOf(mine, BigInt(data.totalShares))],
    ...(data.me.lockedSharesAtoms !== "0" ? [["Waiting in withdrawals", shareCount(data.me.lockedSharesAtoms)] as const] : []),
    ["Leaving now would pay about", bothCoins([BigInt(data.me.claim.usdcAtoms), BigInt(data.me.claim.xlmAtoms)], coins)],
  ] : null;

  const figures = loading ? [] : coins.map((c) => {
    const held = of(data, c)?.heldAtoms;
    return { figure: held === undefined ? "Not known" : grouped(held), unit: `${c} in the group` };
  });
  return {
    status: loading ? "loading" : data ? "ready" : "unread",
    figures,
    spoken: loading ? "Reading the balance" : figures.map((f) => `${f.figure} ${f.unit}`).join(", "),
    places, moves: [], allMoves: [], holders: [], serious, quiet, pending: [], facts, setUp: null,
  };
}
