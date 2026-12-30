/** Bills: what the screens work out before asking the server, and what the server's answer means to the one looking. */
import { splitEqually, type BillDto, type BillPartDto, type BillsCan } from "@sync-stellar/schemas";
import { formatAtoms, parseDecimal } from "./amount.ts";
import { paidTwiceWords } from "./private/requests.ts";

export const DECIMALS = 7;
/** As typed, or null where it is not an amount above nothing. */
export const atomsFrom = (text: string): bigint | null => {
  const atoms = parseDecimal(text.trim(), DECIMALS);
  return atoms !== null && atoms > 0n && atoms < 1n << 63n ? atoms : null;
};
export const amountOnly = (atoms: bigint | string): string => formatAtoms(atoms, DECIMALS);

// ---- Making one ----

export interface Candidate { key: string; kind: "you" | "person" | "outside"; name: string; picked: boolean; typed: string }
export interface Draft {
  /** By `key`: what each would owe, 0 for one not picked. The payer's own is under "you". */
  shares: Map<string, bigint>;
  /** Own amounts only: what is still to be shared out; below nothing when too much was typed. */
  left: bigint;
  sharedOut: bigint;
  people: number;
  ready: boolean;
}

/** Equal: what does not divide goes to the payer. Own amounts: they must add up to the total exactly. */
export function draftOf(total: bigint, mode: "equal" | "own", candidates: readonly Candidate[]): Draft {
  const picked = candidates.filter((c) => c.picked);
  const others = picked.filter((c) => c.kind !== "you");
  const payer = picked.some((c) => c.kind === "you");
  const shares = new Map<string, bigint>(candidates.map((c) => [c.key, 0n]));
  if (mode === "equal") {
    if (others.length) {
      const { each, own } = splitEqually(total, others.length, payer);
      for (const c of others) shares.set(c.key, each);
      const you = candidates.find((c) => c.kind === "you");
      if (you) shares.set(you.key, own);
    }
  } else {
    for (const c of picked) shares.set(c.key, parseDecimal(c.typed.trim() || "0", DECIMALS) ?? -1n);
  }
  const bad = [...shares.values()].some((v) => v < 0n);
  const sharedOut = [...shares.values()].reduce((s, v) => s + (v > 0n ? v : 0n), 0n);
  // What does not divide is the payer's even when they take no share: it is asked of nobody.
  const left = total - sharedOut;
  return {
    shares, left, sharedOut, people: picked.length,
    ready: total > 0n && others.length > 0 && !bad && others.every((c) => shares.get(c.key)! > 0n) && (mode === "equal" || left === 0n),
  };
}

/** The body the server takes, from a draft that is ready. */
export function billBody(input: {
  context: { kind: "group"; groupId: string } | { kind: "direct"; personId: string };
  assetId: string; total: bigint; title: string; candidates: readonly Candidate[]; draft: Draft;
}) {
  const parts = input.candidates.filter((c) => c.picked && c.kind !== "you").map((c) => ({
    ...(c.kind === "person" ? { personId: c.key } : { label: c.name }), amountAtoms: input.draft.shares.get(c.key)!.toString(),
  }));
  const asked = parts.reduce((s, p) => s + BigInt(p.amountAtoms), 0n);
  return {
    private: false as const, context: input.context, assetId: input.assetId, totalAtoms: input.total.toString(),
    // Exactly what is not asked of the others.
    ownAtoms: (input.total - asked).toString(), title: input.title.trim(), parts,
  };
}

// ---- Looking at one ----

/** A private part that was paid twice, as each of the two is told. Null: it wasn't. */
export function paidTwice(part: BillPartDto, creatorId: string, viewer: string, nameOf: (userId: string) => string): string | null {
  if (!part.sealed || part.state !== "attention") return null;
  if (viewer === creatorId) return `${nameOf(part.personId!)} paid this twice. Both payments are in your private money.`;
  return paidTwiceWords(nameOf(creatorId));
}

const DAY = 86400_000;

export interface BillRow {
  partId: string;
  personId: string | null;
  name: string;
  amount: bigint;
  status: string;
  paid: boolean;
  /** What the person owed can do from the row. */
  action: "remind" | "link" | null;
  /** Whether it can still be marked paid elsewhere, or taken back. */
  open: boolean;
}
export interface BillCard {
  id: string;
  title: string;
  who: string;
  total: bigint;
  assetId: string;
  /** Of what is owed to the payer, what has come back or was settled. */
  back: bigint;
  owed: bigint;
  headline: string;
  done: boolean;
  count: string | null;
  rows: BillRow[];
  /** The viewer's own part, where they were asked. */
  mine: { partId: string; requestId: string | null; amount: bigint; canPay: boolean; status: string; paidAt: string | null; off?: boolean } | null;
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
export const dayAndTime = (iso: string) => `${new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}, ${clock(iso)}`;
const settled = (p: BillPartDto) => p.state === "paid" || p.state === "paid_outside";

export function partStatus(p: BillPartDto, now: number): string {
  const when = p.paidAt ? (now - Date.parse(p.paidAt) < DAY ? ` ${clock(p.paidAt)}` : ` ${dayAndTime(p.paidAt)}`) : "";
  switch (p.state) {
    case "paid": return p.personId === null ? `Paid by link,${when || " confirmed"}` : `Paid${when}`;
    case "paid_outside": return "Paid outside Sync";
    case "waiting": return p.personId === null && p.linkExpiresAt && Date.parse(p.linkExpiresAt) > now ? "Not yet, has a link" : "Not yet";
    case "paying": return "Paying now";
    case "sent": return "Says sent";
    case "declined": return "Said no";
    case "cancelled": return "Taken back";
    case "expired": return "Ran out";
    case "attention": return p.sealed ? "Paid twice" : "Needs a look";
  }
}

/** A public bill. A private one is shown by its own card, from what this device can open. */
/**
 * The card with only the buttons this server can act on. Ending a part (outside Sync, taking it back, saying no) always
 * works; asking again, a link and paying may be switched off.
 */
export function usable(card: BillCard, can: BillsCan): BillCard {
  return {
    ...card,
    rows: card.rows.map((row) => ((row.action === "remind" && !can.split) || (row.action === "link" && !can.link) ? { ...row, action: null } : row)),
    mine: card.mine && !can.pay ? { ...card.mine, off: true } : card.mine,
  };
}

export function billCard(bill: BillDto, viewer: string, nameOf: (userId: string) => string, now: number): BillCard {
  const owed = bill.creatorId === viewer;
  const sum = (parts: readonly BillPartDto[]) => parts.reduce((s, p) => s + BigInt(p.amountAtoms ?? "0"), 0n);
  const live = bill.parts.filter((p) => p.state !== "cancelled");
  const paid = live.filter(settled);
  const own = BigInt(bill.ownAtoms ?? "0");
  const creator = owed ? "You" : nameOf(bill.creatorId);
  const mine = bill.parts.find((p) => p.mine) ?? null;
  const done = live.length > 0 && paid.length === live.length;
  const headline = owed ? (done ? `All ${amountOnly(sum(paid))} back to you` : `${amountOnly(sum(paid))} of ${amountOnly(sum(live))} back to you`)
    : mine ? (settled(mine) ? `You paid ${amountOnly(mine.amountAtoms!)}` : `Your part: ${amountOnly(mine.amountAtoms!)}`)
      : done ? "All paid" : "Not all paid";
  return {
    id: bill.id, title: bill.title ?? "A bill", who: `${creator} paid. ${bill.parts.length + (own > 0n ? 1 : 0)} split it.`,
    total: BigInt(bill.totalAtoms ?? "0"), assetId: bill.assetId ?? "", back: sum(paid), owed: sum(live), headline, done,
    count: owed ? null : `${paid.length} of ${live.length} paid`,
    rows: owed ? bill.parts.map((p): BillRow => {
      const waiting = p.state === "waiting";
      return {
        partId: p.id, personId: p.personId, name: p.personId ? nameOf(p.personId) : p.label ?? "Someone", amount: BigInt(p.amountAtoms ?? "0"),
        status: partStatus(p, now), paid: settled(p),
        // A reminder is taken at most once a day, the first a day after asking.
        action: !waiting ? null : p.personId === null ? "link" : now - Date.parse(p.remindedAt ?? bill.createdAt) >= DAY ? "remind" : null,
        open: waiting || p.state === "declined" || p.state === "expired",
      };
    }) : [],
    mine: !owed && mine ? {
      partId: mine.id, requestId: mine.requestId, amount: BigInt(mine.amountAtoms ?? "0"), canPay: mine.state === "waiting" || mine.state === "paying",
      status: partStatus(mine, now), paidAt: mine.paidAt,
    } : null,
  };
}
