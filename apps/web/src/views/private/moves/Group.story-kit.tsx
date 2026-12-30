/** MADE-UP worlds for the group, swap, lending and way-out stories. No person, amount or address here is real. */
import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import { money } from "../../../../.storybook/money.ts";
import { ADA, ok, RAVI, uuid } from "../../../../.storybook/example.ts";
import { contactOf, peopleLive, somePeople } from "../../../../.storybook/people.ts";
import type { Reply } from "../../../../.storybook/world.ts";
import type { PrivateClient } from "../../../lib/private/client.ts";
import { exampleAction, exampleOn, EXAMPLE_PERSON } from "../../../lib/private/examples.ts";
import type { Private } from "../../../lib/private/hooks.ts";
import type { ActionKind, ActionView, Snapshot, Step } from "../../../lib/private/types.ts";
import { balances, group as assetGroup, signed, terms } from "../../group/money-tab/story-data/world.tsx";
import { PrivateContext } from "../context.ts";
import { PrivatePage } from "../PrivatePage.tsx";

export const GROUP = signed.group;
export const MINE = "GD4KEXAMPLEADDRESSOFAMEMBERWHOISPRIVATEINTHISGROUP7QPMAAA".slice(0, 52) + "7QPM";

export interface GroupOver {
  name?: string;
  /** Atoms of XLM the reader's private address holds. */
  part?: string;
  /** False: the group still knows the reader by their own account. */
  hidden?: boolean;
  shares?: string;
  rules?: boolean;
  /** False: the group is not set up, and the server refuses to read terms it does not have. */
  setUp?: boolean;
  mode?: "XLM_ONLY" | "MIXED";
  proposal?: boolean;
}

/** Everything a private screen reads about a group. */
export function groupReplies({ name = "Lisbon trip fund", part = "500000000", hidden = true, shares = part, rules = true, mode = "XLM_ONLY", proposal = false, setUp = true }: GroupOver = {}): Reply[] {
  const account = money()[0]!;
  const own = "C".padEnd(56, "A");
  const address = hidden ? MINE : own;
  const held = balances({ groupId: GROUP, mode, me: { sharesAtoms: shares, lockedSharesAtoms: "0", claim: { usdcAtoms: "0", xlmAtoms: part } } });
  const limit = { maxActionAtoms: "0", maxPeriodSpendAtoms: "0", agentBudgetAtoms: "0", minLiquidBps: 0, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" };
  const whole = { limits: { USDC: limit, XLM: limit }, price: null, mode: "XLM_ONLY" as const };
  const read = terms({ ...whole, members: [{ address: hidden && rules ? MINE : own, userId: ADA, approved: true }, { address: signed.holder, userId: RAVI, approved: true }] });
  const proposed = { ...read.active!, ...whole, hash: signed.rules.hash, paramsXdr: signed.rules.paramsXdr, changes: null, approvalDeadline: "2027-01-05T00:00:00.000Z",
    members: [{ address, userId: ADA, approved: false }, { address: signed.holder, userId: RAVI, approved: true }] };
  return [
    account,
    ok(/\/v1\/me$/, { userId: ADA, username: "ada", displayName: "Ada Example", photo: null }),
    ok(/\/v1\/groups$/, { groups: [{ id: GROUP, chainGroupId: "0".repeat(64), name, createdBy: ADA, holds: mode, ...(hidden ? { private: true } : {}) }] }),
    ok(new RegExp(`/v1/groups/${GROUP}$`), {
      group: { id: GROUP, chainGroupId: "0".repeat(64), name, createdBy: ADA },
      members: [{ userId: ADA, displayName: "Ada Example", role: "CREATOR", smartAccount: address }, { userId: RAVI, displayName: "Ravi Example", role: "MEMBER", smartAccount: signed.holder }],
    }),
    ok(/\/asset-vault$/, assetGroup({ mode })),
    ok(/\/asset-vault\/balances$/, held),
    setUp ? ok(/\/asset-vault\/terms$/, { ...read, active: rules ? read.active : null, proposal: proposal ? proposed : null })
      : [/\/asset-vault\/terms$/, () => new Response(JSON.stringify({ error: { code: "GROUP_NOT_SET_UP", requestId: "story" } }), { status: 409, headers: { "content-type": "application/json" } })],
    ...money(),
  ];
}

export interface Behaviour {
  calls?: string[];
  /** The passkey prompt is closed: the step stays where it was. */
  cancel?: boolean;
}

/** A wallet that remembers what was asked and moves the made-up actions on. */
function standIn(get: () => Snapshot, set: (next: Snapshot) => void, behave: Behaviour): PrivateClient {
  const calls = behave.calls ?? [];
  const put = (slot: string, kind: ActionKind, step: Step, fields: Partial<ActionView> = {}) => {
    const made = exampleAction(kind, step);
    set({ ...get(), actions: { ...get().actions, [slot]: { ...made, ...fields, step, need: made.need } } });
  };
  const drop = (slot: string) => set({ ...get(), actions: Object.fromEntries(Object.entries(get().actions).filter(([name]) => name !== slot)) });
  const has = (slot: string) => get().actions[slot];
  return {
    snapshot: get,
    async groupIn({ groupId, amount }: { groupId: string; amount: bigint }) { calls.push("groupIn"); put(`groupIn:${groupId}`, "groupIn", "NEEDS_MEMBER_PASSKEY", { amount, groupId }); },
    async confirmMember(groupId: string) {
      calls.push("confirm");
      const slot = `groupIn:${groupId}`;
      if (behave.cancel) return put(slot, "groupIn", "NEEDS_MEMBER_PASSKEY", { ...has(slot), error: { code: "SIGN_CANCELLED" } });
      put(slot, "groupIn", "WAITING_FOR_RULES", { ...has(slot), error: null });
    },
    async approveRules(groupId: string) { calls.push("approve"); put(`groupIn:${groupId}`, "groupIn", "WAITING_FOR_APPROVALS", has(`groupIn:${groupId}`)); },
    async groupOut(groupId: string) { calls.push("groupOut"); put(`groupOut:${groupId}`, "groupOut", "LEAVING", { groupId }); },
    async chooseLeave(groupId: string, choice: { how: string }) { calls.push(`choose ${choice.how}`); put(`groupOut:${groupId}`, "groupOut", "LEAVING", { groupId }); },
    async swap({ asset, amount }: { asset: 1 | 2; amount: bigint }) {
      calls.push("quote");
      put("swap", "swap", "NEEDS_CONFIRM", { asset, amount, getAsset: asset === 1 ? 2 : 1, getAmount: asset === 1 ? amount / 10n : amount * 10n });
    },
    async confirmSwap() { calls.push("swap"); put("swap", "swap", "PROVING", has("swap")); },
    async lend(amount: bigint) { calls.push("lend"); put("lendIn", "lendIn", "LENDING", { amount }); },
    async lendBack() { calls.push("lendBack"); put("lendOut", "lendOut", "WITHDRAWING"); },
    async readLending() { calls.push("read"); },
    async exitNote({ position }: { position: number }) { calls.push(`exit ${position}`); put("exitNote", "exitNote", "EXPORTED"); },
    async dismiss(slot: string) { calls.push(`dismiss ${slot}`); drop(slot); },
    async sync() {}, async tick() { calls.push("tick"); },
  } as unknown as PrivateClient;
}

const ben = contactOf(EXAMPLE_PERSON, "ben", "Ben Example", { chatId: uuid("7") });
const people = peopleLive({ ...somePeople, contacts: [ben, contactOf(uuid("2"), "leo", "Leo Example", { chatId: uuid("6") })] });
const hashChange = (listener: () => void) => { addEventListener("hashchange", listener); return () => removeEventListener("hashchange", listener); };

/** The Private page over a made-up wallet, moved by the address as in the app. */
export function Shown({ snapshot = exampleOn, at = "", behave }: { snapshot?: Snapshot; at?: string; behave?: Behaviour }) {
  const [state, setState] = useState(snapshot);
  const now = useRef(state);
  const client = useMemo(() => standIn(() => now.current, (next) => { now.current = next; setState(next); }, behave ?? {}), []);
  const wallet: Private = { snapshot: state, absent: false, client, retry: () => {} };
  const hash = useSyncExternalStore(hashChange, () => location.hash);
  const here = hash.startsWith("#/wallet/private") ? hash.split("/").slice(3).join("/") : at;
  return <PrivateContext.Provider value={wallet}><PrivatePage wallet={wallet} people={people} at={here} /></PrivateContext.Provider>;
}

export const hashOf = (at: string): string => (at ? `#/wallet/private/${at}` : "#/wallet/private");

/** One action in the state asked for, under its own slot. */
export function acting(kind: ActionKind, step: Step, fields: Partial<ActionView> = {}, over: Partial<Snapshot> = {}): Snapshot {
  const slot = kind === "groupIn" || kind === "groupOut" ? `${kind}:${GROUP}` : kind;
  const made = exampleAction(kind, step);
  const action = { ...made, ...(made.groupId ? { groupId: GROUP, address: MINE, rulesHash: signed.rules.hash } : {}), ...fields };
  return { ...exampleOn, ...over, actions: { [slot]: action } };
}
