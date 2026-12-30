/** Made-up answers of the exit check, for its stories and tests. Nothing here is real. */
import type { ExitCheck, ExitState } from "@sync-stellar/schemas";
import { exitView, type ExitView, type Input } from "./model.ts";

export const GROUP = "12121212-1111-4111-8111-121212121212";
const id = (n: number): string => `${n.toString(16).repeat(8)}-1111-4111-8111-${n.toString(16).repeat(12)}`;
const NAMES = ["Ada Example", "Ravi", "Mei", "Noor", "Maximiliana Theodora Vanderbilt-Konstantinopolous", "Sam", "Kim", "Lee", "Ola", "Pia", "Tom", "Uma", "Vic", "Wen", "Yan", "Zed"];
/** The first is the reader. */
export const people = (count = 4): { userId: string; displayName: string }[] => NAMES.slice(0, count).map((displayName, i) => ({ userId: id(i), displayName }));
export const ME = id(0);
export const NOW = Date.parse("2026-12-28T18:00:00.000Z");
export const at = (minutes: number): string => new Date(NOW + minutes * 60_000).toISOString();

export const STATE: Record<string, ExitState> = { could: "CAN_LEAVE", cant: "CANNOT_LEAVE", empty: "NOTHING_IN", unknown: "NOT_CHECKED" };

type Result = NonNullable<ExitCheck["result"]>;
export type Mine = NonNullable<Result["mine"]>;
export const mine = (over: Partial<Mine> = {}): Mine => ({
  state: "CAN_LEAVE", reasons: [], why: null, amounts: { usdcAtoms: "1920000000", xlmAtoms: "4800000000" }, sharesAtoms: "100", lockedSharesAtoms: "0", ledger: 10, warnings: [], ...over,
});

export interface Made {
  /** One word each, the reader first: could, cant, empty, unknown. */
  states?: readonly string[];
  result?: Partial<Result> | null;
  own?: Partial<Mine>;
  /** Holders who are no longer members. */
  left?: readonly string[];
}
export function check({ states = ["could", "could", "could", "could"], result, own, left = [] }: Made = {}, over: Partial<ExitCheck> = {}): ExitCheck {
  const members = [
    ...states.map((s, i) => ({ userId: id(i) as string | null, me: i === 0, state: STATE[s]! })),
    ...left.map((s) => ({ userId: null, me: false, state: STATE[s]! })),
  ];
  const first = states[0] ?? "could";
  return {
    status: "ON", checking: false, canAskAt: null, notProven: ["PASSKEY_IN_HAND", "ACCEPTED_LATER", "ALL_AT_ONCE", "SIGNED_FEE", "SPONSOR_DAILY_ROOM"],
    result: result === null ? null : {
      checkedAt: at(-9), old: false, failed: null, members,
      mine: mine({ state: STATE[first]!, ...(first === "could" ? {} : { amounts: null }), ...(first === "unknown" ? { why: "NODE_UNAVAILABLE" } : {}), ...(first === "cant" ? { reasons: ["NO_PASSKEY_RULE"] } : {}), ...own }),
      ...result,
    },
    ...over,
  };
}

export const input = (data: ExitCheck | null, over: Partial<Input> = {}, count = 4): Input => ({
  data, unread: false, offline: false, now: NOW, groupId: GROUP, me: ME, members: people(count), coins: ["USDC", "XLM"],
  chatOf: (userId) => `#/people/chat/${userId}`, ...over,
});
export const viewOf = (made: Made = {}, over: Partial<Input> = {}, count = 4, data: Partial<ExitCheck> = {}): ExitView =>
  exitView(input(check({ states: Array.from({ length: count }, () => "could"), ...made }, data), over, count))!;
