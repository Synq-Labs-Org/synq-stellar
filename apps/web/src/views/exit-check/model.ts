/**
 * What the exit check says, from the server's answer and nothing else. Pure. The rule it keeps: "Everyone could leave"
 * only for a fresh rehearsal that got through, where every member and holder could leave or has nothing in, and at
 * least one could. Anything missing, old or not understood is said as not checked.
 */
import { EXIT_REASONS, EXIT_UNCHECKED, type ExitCheck, type ExitReason, type ExitUnchecked } from "@sync-stellar/schemas";
import { coinAmount, type Coin } from "../../lib/asset-groups.ts";
import {
  ACT, againIn, ago, checked, couldNot, lastCheck, LINE, message, NOT_KNOWN, notCheckedYet, onlySees, REASON, severalCouldNot, SOMEONE_LEFT,
  TITLE, TRUTH, TRUTH_RUNNING, WHY, WORD,
} from "./words.ts";

/** Older than this, a rehearsal shows nothing as fine, whatever the server's flag said when it was read. */
export const OLD_MS = 26 * 3_600_000;

export type Kind = keyof typeof WORD;
export type Action =
  | { type: "link"; label: string; href: string }
  | { type: "ask"; label: string; disabled: boolean }
  | { type: "ways"; label: string; reason: ExitReason };

export interface Person {
  key: string;
  name: string;
  /** The name the face's initial is taken from: the reader's own, not "You". */
  face: string;
  me: boolean;
  kind: Kind;
  word: string;
  /** The reader's own, when a fresh rehearsal says they could leave: an amount each coin, or "Not known". */
  amounts: string | null;
  /** Why the reader could not, first first. Empty for anybody else. */
  reasons: readonly ExitReason[];
  why: ExitUnchecked | null;
  endsSoon: boolean;
  /** With a withdrawal waiting: the part that is not in the queue. */
  unqueued: string | null;
  /** To the contact's chat, only for somebody else who could not and is a contact. */
  chat: string | null;
}

export type State = "reading" | "offline" | "unread" | "checking" | "never" | "old" | "failed" | "you" | "other" | "unknown" | "empty" | "all";

export interface ExitView {
  /** The group, for the ways into its other pages. */
  group: string;
  state: State;
  title: string;
  line: string;
  tone: "fine" | "warn" | "plain";
  /** "9 min ago", for the pill. */
  when: string | null;
  main: Action | null;
  /** A quiet "Check again" where the main button is something else, or there is none. */
  again: Extract<Action, { type: "ask" }> | null;
  /** Asking for a new rehearsal, for a person's sheet: null while one runs or nothing can be read. */
  recheck: Extract<Action, { type: "ask" }> | null;
  truth: string | null;
  notTried: boolean;
  people: readonly Person[];
}

export interface Input {
  /** Null while reading, or when it could not be read. */
  data: ExitCheck | null;
  unread: boolean;
  offline: boolean;
  now: number;
  groupId: string;
  me: string;
  members: readonly { userId: string; displayName: string }[];
  /** The coins the group holds. */
  coins: readonly Coin[];
  /** The group's vault holds money as it is read now. */
  held?: boolean;
  /** The chat with a contact, or null when they are none. */
  chatOf: (userId: string) => string | null;
}

/** The first thing to say, first. */
const ORDER = Object.keys(REASON) as ExitReason[];
const knownReasons = (all: readonly string[]): ExitReason[] => ORDER.filter((r) => all.includes(r) && (EXIT_REASONS as readonly string[]).includes(r));
const knownWhy = (why: string | null | undefined): ExitUnchecked =>
  (EXIT_UNCHECKED as readonly string[]).includes(why ?? "") ? why as ExitUnchecked : "UNKNOWN_ANSWER";

/** Both coins the group holds, and any other the server says would be paid: money is never left out. Null is not zero. */
export function money(amounts: { usdcAtoms: string; xlmAtoms: string } | null, coins: readonly Coin[]): string {
  if (!amounts) return NOT_KNOWN;
  const of = { USDC: amounts.usdcAtoms, XLM: amounts.xlmAtoms } as const;
  return (["USDC", "XLM"] as const).filter((c) => coins.includes(c) || of[c] !== "0").map((c) => coinAmount(of[c], c)).join(" and ");
}

/** What one row says, from a state that may come from a newer server. */
function kindOf(state: string): Kind {
  return state === "CAN_LEAVE" ? "could" : state === "CANNOT_LEAVE" ? "cant" : state === "NOTHING_IN" ? "empty" : "unknown";
}

interface Row { userId: string | null; me: boolean; state: string }

/** Every member now, and every holder the rehearsal named: somebody who joined since it ran is not checked. */
function rowsOf(input: Input): { row: Row; listed: boolean }[] {
  const found = input.data?.result?.members ?? [];
  const rows = found.map((row) => ({ row: row as Row, listed: true }));
  for (const m of input.members) {
    if (!found.some((f) => f.userId === m.userId || (f.me && m.userId === input.me))) rows.push({ row: { userId: m.userId, me: m.userId === input.me, state: "NOT_CHECKED" }, listed: false });
  }
  // The reader stands first.
  return rows.sort((a, b) => Number(b.row.me) - Number(a.row.me));
}

export function exitView(input: Input): ExitView | null {
  const { data, now } = input;
  // Not switched on, no vault yet, or the earlier kind of group: nothing is shown at all.
  if (data && data.status !== "ON") return null;
  const result = data?.result ?? null;
  const checkedAt = result ? Date.parse(result.checkedAt) : null;
  const when = checkedAt === null ? null : ago(checkedAt, now);
  const old = !!result && (result.old || !(now - checkedAt! <= OLD_MS));
  const checking = !input.offline && !!data?.checking;
  const stale = input.offline || input.unread || !data || checking;
  const mine = result?.mine ?? null;
  // A rehearsal that found nothing in anybody, in a group that holds money now: it ran before the money came.
  const before = !!input.held && !!result && !result.failed && result.members.every((m) => m.state === "NOTHING_IN");

  const people: Person[] = rowsOf(input).map(({ row, listed }, i) => {
    const known = input.members.find((m) => m.userId === (row.me ? input.me : row.userId))?.displayName;
    const name = row.me ? "You" : row.userId === null ? SOMEONE_LEFT : known ?? SOMEONE_LEFT;
    let kind = stale ? "unknown" : kindOf(row.state);
    let reasons: ExitReason[] = [];
    let why: ExitUnchecked | null = !listed ? "NOT_YET" : null;
    if (row.me && mine && !stale) {
      const own = kindOf(mine.state);
      // The two should agree. Where they do not, the worse is believed.
      const worse = (["unknown", "cant", "could", "empty"] as const).find((k) => k === kind || k === own)!;
      kind = worse;
      reasons = worse === "cant" ? knownReasons(mine.reasons) : [];
      why = worse === "unknown" ? knownWhy(mine.why) : null;
      // Told it could not, for a reason this app does not know: said as not checked.
      if (worse === "cant" && reasons.length === 0) { kind = "unknown"; why = "UNKNOWN_ANSWER"; }
    } else if (row.me && kind === "cant") { kind = "unknown"; why = "UNKNOWN_ANSWER"; }
    if (result?.failed && !stale && kind !== "cant") { kind = "unknown"; why = knownWhy(result.failed); }
    if (before && !stale && kind === "empty") { kind = "unknown"; why = "NOT_YET"; }
    if (checking) kind = "checking";
    else if (old && !stale) kind = "old";
    const own = row.me && !stale && !old && mine;
    return {
      key: row.userId ?? (row.me ? "me" : `left-${i}`), name, face: known ?? name, me: row.me, kind, word: WORD[kind],
      amounts: own && kind === "could" ? money(mine.amounts, input.coins) : null,
      reasons: kind === "cant" ? reasons : [], why: kind === "unknown" ? why : null,
      endsSoon: !!own && mine.warnings.includes("ENTRY_ENDS_SOON"),
      unqueued: own && kind === "cant" && reasons.length === 1 && reasons[0] === "WITHDRAWAL_QUEUED" && mine.amounts ? money(mine.amounts, input.coins) : null,
      chat: !row.me && row.userId !== null && kind === "cant" ? input.chatOf(row.userId) : null,
    };
  });

  const canAskAt = data?.canAskAt ? Date.parse(data.canAskAt) : 0;
  const wait = canAskAt > now ? Math.ceil((canAskAt - now) / 60_000) : 0;
  const ask = (label: string): Extract<Action, { type: "ask" }> => ({ type: "ask", label: wait ? againIn(wait) : label, disabled: wait > 0 });
  const running = input.offline || input.unread || !data || checking;
  const base = { group: input.groupId, when, people, main: null, again: null, recheck: running ? null : ask(ACT.again), truth: result ? TRUTH : null, notTried: !!data?.notProven.includes("PASSKEY_IN_HAND"), tone: "plain" as const };

  if (input.offline) return { ...base, when: null, truth: null, state: "offline", title: TITLE.offline, line: LINE.offline };
  if (input.unread) return { ...base, when: null, truth: null, state: "unread", title: TITLE.unknown, line: LINE.unread, main: { type: "ask", label: ACT.again, disabled: false } };
  if (!data) return { ...base, truth: null, state: "reading", title: TITLE.reading, line: "" };
  if (checking) return { ...base, when: null, truth: TRUTH_RUNNING, state: "checking", title: TITLE.checking, line: LINE.checking };
  if (!result) return { ...base, state: "never", title: TITLE.never, line: LINE.never, main: ask(ACT.now) };
  if (old) return { ...base, state: "old", title: TITLE.old, line: lastCheck(when!), main: ask(ACT.now) };
  if (before) return { ...base, truth: null, state: "unknown", title: TITLE.unknown, line: LINE.since, main: ask(ACT.now) };

  const cant = people.filter((p) => p.kind === "cant");
  const you = cant.find((p) => p.me);
  if (you) {
    const first = you.reasons[0]!;
    const main = fix(first, input.groupId);
    return { ...base, state: "you", tone: "warn", title: TITLE.you, line: REASON[first], main, again: main ? null : ask(ACT.again) };
  }
  if (cant.length) {
    const one = cant.length === 1 ? cant[0]! : null;
    const main: Action | null = one?.chat ? { type: "link", label: message(one.name), href: one.chat } : null;
    return {
      ...base, state: "other", tone: "warn", title: one ? couldNot(one.name) : severalCouldNot(cant.length),
      line: one && one.name !== SOMEONE_LEFT ? onlySees(one.name, "why") : LINE.onlyThey, main, again: ask(ACT.again),
    };
  }
  const open = people.filter((p) => p.kind === "unknown");
  if (result.failed || open.length) {
    const own = open.find((p) => p.me);
    const line = result.failed ? WHY[knownWhy(result.failed)]
      : own ? (own.why === "NOT_YET" ? "You weren’t in the last check." : WHY[own.why ?? "UNKNOWN_ANSWER"])
        : open.length === 1 ? notCheckedYet(open[0]!.name) : LINE.some;
    return { ...base, state: result.failed ? "failed" : "unknown", title: TITLE.unknown, line, main: ask(ACT.again) };
  }
  if (!people.some((p) => p.kind === "could")) {
    return { ...base, truth: null, state: "empty", title: TITLE.empty, line: LINE.empty, main: { type: "link", label: ACT.addMoney, href: `#/g/${input.groupId}/funding` }, again: ask(ACT.again) };
  }
  return { ...base, state: "all", tone: "fine", title: TITLE.everyone, line: checked(when!), main: ask(ACT.again) };
}

/** The one thing the app can really do about a reason, or nothing. A missing passkey has no way in the app. */
export function fix(reason: ExitReason, groupId: string): Action | null {
  switch (reason) {
    case "WITHDRAWAL_QUEUED": return { type: "link", label: ACT.see, href: `#/g/${groupId}/vault` };
    case "POOL_CANNOT_PAY": return { type: "link", label: ACT.takeOut, href: `#/g/${groupId}/vault?leave` };
    case "FEE_OVER_CEILING": case "PAYER_UNAVAILABLE": case "ENTRY_ARCHIVED": case "WRONG_CODE": return { type: "ways", label: ACT.ways, reason };
    case "NO_PASSKEY_RULE": case "WORTH_NOTHING": return null;
  }
}
