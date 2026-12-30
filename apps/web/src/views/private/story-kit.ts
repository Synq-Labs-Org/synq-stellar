/** A MADE-UP private wallet for stories and tests: it remembers what was asked and answers from the story. Nothing is real. */
import { useMemo, useRef, useState } from "react";
import type { PrivateClient } from "../../lib/private/client.ts";
import type { PrivateError } from "../../lib/private/errors.ts";
import { exampleAction, exampleOn, EXAMPLE_WORDS } from "../../lib/private/examples.ts";
import type { Private } from "../../lib/private/hooks.ts";
import type { ActionKind, Snapshot, Step } from "../../lib/private/types.ts";

/** Twelve plainly made-up words, all different, so that the three that are asked for can be told apart. */
export const MADE_UP_WORDS = EXAMPLE_WORDS.map((word, i) => `${word}${String.fromCharCode(97 + i)}`);

export interface Behaviour {
  /** Every call, in order. */
  calls?: string[];
  restore?: PrivateError | null;
  /** The passkey prompt is closed: nothing changes. */
  cancel?: boolean;
  /** Where a started action stops. */
  stops?: Partial<Record<ActionKind, Step>>;
  /** Publishing the receiving key never answers: the press stays under way. */
  slow?: boolean;
  /** The words are good and nothing was ever paid to them. */
  empty?: boolean;
}

export function standIn(get: () => Snapshot, set: (next: Snapshot) => void, behave: Behaviour = {}): PrivateClient {
  const calls = behave.calls ?? [];
  const put = (slot: ActionKind, step: Step, fields: object = {}, error: PrivateError | null = null) => {
    const made = exampleAction(slot, step);
    set({ ...get(), actions: { ...get().actions, [slot]: { ...made, ...fields, step: made.step, need: made.need, error } } });
  };
  const start = (slot: ActionKind) => async (input: { amount: bigint; asset: 1 | 2 }) => {
    calls.push(slot);
    put(slot, behave.stops?.[slot] ?? (slot === "putIn" ? "NEEDS_PASSKEY" : "PROVING"), input);
  };
  return {
    snapshot: get,
    putIn: start("putIn"), pay: start("pay"), takeOut: start("takeOut"), swap: start("swap"),
    async signPutIn() {
      calls.push("sign");
      const action = get().actions.putIn!;
      put("putIn", behave.cancel ? "NEEDS_PASSKEY" : "CONFIRMING", action, behave.cancel ? { code: "SIGN_CANCELLED" } : null);
    },
    newCode: () => [...MADE_UP_WORDS],
    async keepCode() { calls.push("keep"); set({ ...get(), status: "ON", receivingKey: "NOT_PUBLISHED" }); return null; },
    async publishKey() {
      calls.push("publish");
      if (behave.slow) return new Promise<void>(() => {});
      set({ ...get(), ...(behave.cancel ? { error: { code: "SIGN_CANCELLED" } } : { error: null, receivingKey: "PUBLISHED" }) });
    },
    async restore() {
      calls.push("restore");
      if (behave.restore) return behave.restore;
      set({ ...exampleOn, config: get().config, ...(behave.empty ? { balances: exampleOn.balances.map((b) => ({ ...b, available: 0n, pending: 0n })) } : {}) });
      return null;
    },
    async revealCode() { calls.push("reveal"); return [...MADE_UP_WORDS]; },
    async forget() { calls.push("forget"); set({ ...get(), status: "OFF" }); },
    async dismiss(slot: string) {
      calls.push(`dismiss ${slot}`);
      set({ ...get(), actions: Object.fromEntries(Object.entries(get().actions).filter(([name]) => name !== slot)) });
    },
    async acceptNewKey() { calls.push("accept"); },
    async sync() { calls.push("sync"); },
    async tick() { calls.push("tick"); },
    async readLending() {},
  } as unknown as PrivateClient;
}

export function useStandIn(from: Snapshot, behave?: Behaviour): Private {
  const [snapshot, setSnapshot] = useState(from);
  const now = useRef(snapshot);
  const client = useMemo(() => standIn(() => now.current, (next) => { now.current = next; setSnapshot(next); }, behave), []);
  return { snapshot, absent: snapshot.status === "ABSENT", client, retry: () => behave?.calls?.push("retry") };
}
