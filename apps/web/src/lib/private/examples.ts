/** MADE-UP states, for stories only. No amount, address or person here is real. */
import { PRIVATE_ERRORS, type PrivateErrorCode } from "./errors.ts";
import type { Private } from "./hooks.ts";
import { ASSETS } from "./pins.ts";
import { EMPTY_SNAPSHOT, needOf, STEPS, type ActionKind, type ActionView, type LeaveOptions, type Snapshot, type Step } from "./types.ts";

const ONE = 10_000_000n;
const PERSON = "00000000-0000-4000-8000-000000000001";
const GROUP = "00000000-0000-4000-8000-000000000002";
const ADDRESS = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export const EXAMPLE_PERSON = PERSON;
export const EXAMPLE_GROUP = GROUP;
export const EXAMPLE_WORDS = "example example example example example example example example example example example example".split(" ");

export const exampleLeave = {
  stuckPool: { queued: null, unwind: [], giveUp: { pools: ["C".padEnd(56, "A")], receive: String(15n * ONE), lose: String(10n * ONE) }, canQueue: true },
  queued: { queued: { requestId: "b".repeat(64), shares: String(25n * ONE), reason: "WAITING_FOR_LIQUIDITY", deadline: "2027-01-05T00:00:00.000Z" }, unwind: [], giveUp: null, canQueue: false },
} satisfies Record<string, LeaveOptions>;

export function exampleAction(kind: ActionKind, step: Step, error: PrivateErrorCode | null = null): ActionView {
  return {
    id: `example-${kind}`, kind, step, need: needOf(step), error: error ? { code: error, ...(error === "RECOVERY_UNKNOWN_WORD" ? { place: 3 } : {}) } : null,
    asset: 1, amount: 25n * ONE,
    ...(kind === "swap" ? { getAsset: 2 as const, getAmount: 25_000_000n, quoteDeadline: 1_800_000_000 } : {}),
    ...(kind === "pay" ? { personId: PERSON } : {}),
    ...(kind === "takeOut" || kind === "exitNote" ? { to: ADDRESS } : {}),
    ...(kind === "groupIn" || kind === "groupOut" ? { groupId: GROUP, address: ADDRESS, rulesHash: "a".repeat(64) } : {}),
    ...(step === "NEEDS_LEAVE_DECISION" || step === "WAITING_IN_QUEUE" ? { leave: exampleLeave[step === "WAITING_IN_QUEUE" ? "queued" : "stuckPool"] } : {}),
    ...(step === "EXPORTED" ? { call: { contract: "C".padEnd(56, "A"), fn: "open_exit", args: ["AAAAAQ=="] } } : {}),
  };
}

const config: NonNullable<Snapshot["config"]> = {
  assets: ASSETS.map((a) => ({ ...a, maxPayIn: "1000000000", maxTotal: "10000000000" })),
  swap: { on: true, label: "Example price", price: { testDollarAtoms: "1", xlmAtoms: "10" }, rounding: "", quoteSeconds: 120 },
  payInOn: true, oneTimeAddressesOn: true,
  facts: { ledger: ["Example fact."], relayer: ["Example fact."], trader: ["Example fact."], notice: "Example fact.", openExit: "Example fact.", oneTimeAddress: "Example fact." },
};

export const exampleOn: Snapshot = {
  ...EMPTY_SNAPSHOT, status: "ON", syncedAt: 1_800_000_000_000, receivingKey: "PUBLISHED", config,
  balances: [{ asset: 1, symbol: "XLM", available: 120n * ONE, pending: 0n }, { asset: 2, symbol: "TEST_DOLLAR", available: 4n * ONE, pending: 0n }],
  notes: [{ position: 0, asset: 1, amount: 120n * ONE }],
  history: [
    { id: "1", type: "SENT", asset: 1, amount: 5n * ONE, at: 1_800_000_000, personId: PERSON },
    { id: "2", type: "RECEIVED", asset: 1, amount: 3n * ONE, at: null, personId: PERSON, claimed: true, memo: "Example note" },
    { id: "3", type: "TOOK_OUT", asset: 1, amount: 2n * ONE, at: 1_799_990_000, to: ADDRESS },
    { id: "4", type: "SWAPPED", asset: 1, amount: 10n * ONE, at: 1_799_980_000 },
    { id: "5", type: "SWAP_IN", asset: 2, amount: ONE, at: null },
    { id: "6", type: "GROUP_IN", asset: 1, amount: 10n * ONE, at: 1_799_970_000, groupId: GROUP },
    { id: "7", type: "GROUP_OUT", asset: 1, amount: 10n * ONE, at: 1_799_960_000, groupId: GROUP },
    { id: "8", type: "PUT_IN", asset: 1, amount: 140n * ONE, at: null },
  ],
};

export const exampleSnapshots = {
  loading: EMPTY_SNAPSHOT,
  absent: { ...EMPTY_SNAPSHOT, status: "ABSENT" },
  unreachable: { ...EMPTY_SNAPSHOT, status: "ERROR", error: { code: "OFFLINE" } },
  off: { ...EMPTY_SNAPSHOT, status: "OFF", config },
  unread: { ...exampleOn, syncedAt: null, syncing: true, balances: exampleOn.balances.map((b) => ({ ...b, available: null, pending: null })), history: [], notes: [] },
  empty: { ...exampleOn, receivingKey: "NOT_PUBLISHED", balances: exampleOn.balances.map((b) => ({ ...b, available: 0n })), history: [], notes: [] },
  on: exampleOn,
  waiting: { ...exampleOn, balances: exampleOn.balances.map((b) => ({ ...b, available: 0n, pending: 120n * ONE })) },
  fetchingKey: { ...exampleOn, keyProgress: 0.4 },
  lent: { ...exampleOn, lending: { address: ADDRESS, worth: 25n * ONE, rate: null, idle: 0n } },
  lentUnread: { ...exampleOn, lending: { address: ADDRESS, worth: null, rate: null, idle: null } },
} satisfies Record<string, Snapshot>;

/** One snapshot with one action in the state asked for, under the slot its hook reads. */
export function exampleWith(kind: ActionKind, step: Step, error: PrivateErrorCode | null = null): Snapshot {
  const slot = kind === "groupIn" || kind === "groupOut" ? `${kind}:${GROUP}` : kind;
  return { ...exampleOn, actions: { [slot]: exampleAction(kind, step, error) } };
}

/** What `usePrivate` returns, with no client behind it: every action does nothing. */
export const examplePrivate = (snapshot: Snapshot): Private => ({ snapshot, absent: snapshot.status === "ABSENT", client: null, retry: () => {} });

export { PRIVATE_ERRORS, STEPS };
