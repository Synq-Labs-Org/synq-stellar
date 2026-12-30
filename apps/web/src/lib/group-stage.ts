/**
 * Where a group of USDC, XLM or both stands, and the one line under its header when there is a next step. Both are read
 * from what the server sent and nothing else: what cannot be read makes no claim and shows no line.
 */
import type { AssetTermsView } from "@sync-stellar/schemas";

export type Phase =
  /** Which kind of group it is has not been read, or could not be. */
  | "reading" | "unread"
  /** A group of the earlier kind. It has no such stages and no line. */
  | "old"
  /** Not set up: people are still coming. */
  | "gathering"
  /** The group's contracts are being set up. */
  | "setting-up"
  /** Set up, and nobody has proposed the first rules. */
  | "no-rules"
  /** The first rules wait for signatures. */
  | "signing"
  /** Everyone signed the first rules and they are not in force yet. */
  | "signed"
  /** Rules in force, nothing in it. */
  | "empty"
  /** Rules in force, money in it (or what it holds cannot be read just now). */
  | "running"
  /** Set up, but its rules cannot be read just now. */
  | "unknown";

/**
 * Rules waiting to replace those in force. `to-sign`: the reader is listed and has not signed. `signed`: has signed.
 * `ready`: everyone who must has signed. `left-out`: the reader is not listed but still holds shares, so their signature
 * is needed, and whether they gave it is not known. `none`: nothing is asked of the reader.
 */
export type Waiting = { for: "to-sign" | "signed" | "ready" | "left-out" | "none"; unsigned: readonly string[] };

export interface Stage {
  phase: Phase;
  paused: boolean;
  agentStopped: boolean;
  expired: boolean;
  /** Only while rules are in force. */
  proposal: Waiting | null;
}

export interface StageInput {
  kind: "reading" | "unread" | "old" | "gathering" | "coins";
  /** The server's status of the contracts, for a coin group. */
  status?: "NOT_STARTED" | "PENDING" | "READY" | undefined;
  terms: AssetTermsView | null;
  /** Null when it cannot be read. */
  totalShares: string | null;
  /** The addresses holding shares. Null when they cannot be read. */
  holders: readonly string[] | null;
  /** The reader's account address. */
  me: string;
  now: number;
}

const still = (phase: Phase): Stage => ({ phase, paused: false, agentStopped: false, expired: false, proposal: null });

export function groupStage({ kind, status, terms, totalShares, holders, me, now }: StageInput): Stage {
  if (kind !== "coins") return still(kind);
  if (status !== "READY") return still(status === "PENDING" ? "setting-up" : "gathering");
  if (!terms) return still("unknown");
  const { active, proposal } = terms;
  const unsigned = proposal?.members.filter((m) => !m.approved).map((m) => m.address) ?? [];
  if (!active) {
    // With no rules ever in force nothing can have been added. Shares all the same mean the reading is not to be trusted.
    if (totalShares !== null && totalShares !== "0") return still("unknown");
    return still(!proposal ? "no-rules" : unsigned.length ? "signing" : "signed");
  }
  let waiting: Waiting | null = null;
  if (proposal) {
    const listed = proposal.members.find((m) => m.address === me);
    const outside = holders?.filter((h) => !proposal.members.some((m) => m.address === h)) ?? null;
    waiting = {
      unsigned,
      // Who holds shares and is left out must sign too: without the holders nobody can say that everyone has.
      for: listed && !listed.approved ? "to-sign"
        : !listed && outside?.includes(me) ? "left-out"
          : !unsigned.length && outside?.length === 0 ? "ready"
            : listed ? "signed" : "none",
    };
  }
  return {
    phase: totalShares === "0" ? "empty" : "running",
    paused: active.paused,
    agentStopped: active.agentRevoked,
    expired: Date.parse(active.expiresAt) <= now,
    proposal: waiting,
  };
}

/** Before these the group is not open: getting started stands in for money, decisions and strategies. */
export const beforeOpen = (phase: Phase): boolean => ["gathering", "setting-up", "no-rules", "signing", "signed"].includes(phase);

export type Section = "money" | "decisions" | "strategies" | "activity" | "members";
export interface Line {
  text: string;
  /** Where the line leads, when it leads anywhere. */
  to: "money" | "decisions" | null;
}

/** The first names of those who have not signed, the reader first. */
function waitingFor(names: readonly string[]): string {
  const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more`] : [...names];
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0] ?? "the others";
}

const EMPTY_LINES: Partial<Record<Section, string>> = {
  decisions: "Agreed. Next: add money", strategies: "Add money first",
  activity: "Start with the first money", members: "Everyone is in. Add money",
};

/** `nameOf` gives "you" for the reader. `me` is the reader's address. */
export function stateLine(stage: Stage, section: Section, me: string, nameOf: (address: string) => string): Line | null {
  if (stage.phase !== "empty" && stage.phase !== "running") return null;
  if (stage.paused) return { text: "Paused. You can still take your money out.", to: null };
  if (stage.agentStopped) return { text: "The agent is stopped. You can still take money out.", to: null };
  // Once the rules have ended no money can be added. The notice under the header says that they have (RulesEnding).
  const empty = stage.phase === "empty" && !stage.expired ? EMPTY_LINES[section] : undefined;
  if (empty) return { text: empty, to: "money" };
  const waiting = stage.proposal;
  // Decisions shows the rules themselves.
  if (!waiting || section === "decisions") return null;
  if (waiting.for === "ready") return { text: "Everyone signed. Start the new rules", to: "decisions" };
  if (waiting.for === "left-out") return { text: "New rules leave you out", to: "decisions" };
  if (waiting.for !== "to-sign") return null;
  const unsigned = [...waiting.unsigned].sort((a, b) => Number(b === me) - Number(a === me)).map(nameOf);
  const text = section === "money" ? "New rules need your yes" : section === "strategies" ? "New rules could change this"
    : section === "activity" ? "Your yes is still needed" : `Waiting for ${waitingFor(unsigned)}`;
  return { text, to: "decisions" };
}

/** Whether the Decisions tab wears its amber dot. */
export const needsYes = (stage: Stage): boolean => stage.proposal?.for === "to-sign" || stage.proposal?.for === "ready" || stage.proposal?.for === "left-out";
