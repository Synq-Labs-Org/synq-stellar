/**
 * What the screens use. `usePrivate` once, near the top; the hooks below take what it returns. Amounts are atoms
 * (7 decimals), steps and errors are codes, and an unread balance is null.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { api } from "../api.ts";
import type { PrivateClient } from "./client.ts";
import { openClients } from "./forget.ts";
import { EMPTY_SNAPSHOT, type ActionView, type LeaveChoice, type Snapshot } from "./types.ts";

const POLL_MS = 4000;
const SYNC_MS = 30_000;

/** Asks first, so that a server without private payments never has the wallet's code loaded. */
async function open(userId: string): Promise<PrivateClient | null> {
  try {
    await api("privateConfig");
  } catch (error) {
    if ((error as { status?: number }).status === 404) return null;
  }
  let found = openClients.get(userId);
  if (!found) {
    found = import("./browser.ts").then(async ({ browserClient }) => {
      const client = browserClient(userId);
      await client.init();
      return client;
    });
    openClients.set(userId, found);
    found.catch(() => openClients.delete(userId));
  }
  return found;
}

export interface Private {
  snapshot: Snapshot;
  /** True: this server has no private payments, so nothing of them is shown. */
  absent: boolean;
  /** Null while loading, or when absent. */
  client: PrivateClient | null;
  retry(): void;
}

export function usePrivate(userId: string): Private {
  const [client, setClient] = useState<PrivateClient | null>(null);
  const [state, setState] = useState<"LOADING" | "ABSENT" | "ERROR" | "OPEN">("LOADING");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let gone = false;
    setClient(null);
    setState("LOADING");
    open(userId).then(
      (c) => { if (!gone) { setClient(c); setState(c ? "OPEN" : "ABSENT"); } },
      () => { if (!gone) setState("ERROR"); },
    );
    return () => { gone = true; };
  }, [userId, attempt]);

  const snapshot = useSyncExternalStore(client?.subscribe ?? never, client?.snapshot ?? (() => EMPTY_SNAPSHOT));
  const on = snapshot.status === "ON";
  useEffect(() => {
    if (!client || !on) return;
    void client.sync().then(() => client.tick());
    const sync = setInterval(() => { if (document.visibilityState === "visible") void client.sync(); }, SYNC_MS);
    const poll = setInterval(() => { if (client.waiting()) void client.tick(); }, POLL_MS);
    return () => { clearInterval(sync); clearInterval(poll); };
  }, [client, on]);

  const shown = useMemo<Snapshot>(
    () => client ? snapshot : { ...EMPTY_SNAPSHOT, status: state === "ABSENT" ? "ABSENT" : state === "ERROR" ? "ERROR" : "LOADING" },
    [client, snapshot, state],
  );
  return {
    snapshot: shown, absent: shown.status === "ABSENT", client,
    retry: () => { if (client && shown.status === "ERROR") void client.init(); else setAttempt((n) => n + 1); },
  };
}
const never = () => () => {};

/** Turning the wallet on, its code and its receiving key. */
export function usePrivateSetup(wallet: Private) {
  const { client, snapshot } = wallet;
  return {
    status: snapshot.status, error: snapshot.error, receivingKey: snapshot.receivingKey,
    /** The 12 words to write down. Show them; never keep them in state, a log or an attribute. */
    newCode: () => client?.newCode() ?? null,
    keepCode: async () => client?.keepCode(),
    restore: async (words: string) => client?.restore(words),
    revealCode: async () => client?.revealCode() ?? null,
    publishKey: async () => client?.publishKey(),
    forget: async () => client?.forget(),
  };
}

function useAction(wallet: Private, slot: string) {
  const action: ActionView | null = wallet.snapshot.actions[slot] ?? null;
  return { action, dismiss: async () => wallet.client?.dismiss(slot) };
}
type Arg<K extends keyof PrivateClient> = PrivateClient[K] extends (input: infer A) => unknown ? A : never;

export function usePutIn(wallet: Private) {
  return { ...useAction(wallet, "putIn"), start: async (input: Arg<"putIn">) => wallet.client?.putIn(input), sign: async () => wallet.client?.signPutIn() };
}
export function usePay(wallet: Private) {
  return {
    ...useAction(wallet, "pay"), start: async (input: Arg<"pay">) => wallet.client?.pay(input),
    acceptNewKey: async (personId: string) => wallet.client?.acceptNewKey(personId),
  };
}
export function useTakeOut(wallet: Private) {
  return { ...useAction(wallet, "takeOut"), start: async (input: Arg<"takeOut">) => wallet.client?.takeOut(input) };
}
export function useSwap(wallet: Private) {
  return {
    ...useAction(wallet, "swap"), price: wallet.snapshot.config?.swap ?? null,
    quote: async (input: Arg<"swap">) => wallet.client?.swap(input), confirm: async () => wallet.client?.confirmSwap(),
  };
}
export function useExitNote(wallet: Private) {
  return { ...useAction(wallet, "exitNote"), notes: wallet.snapshot.notes, start: async (input: Arg<"exitNote">) => wallet.client?.exitNote(input) };
}
export function useGroupIn(wallet: Private, groupId: string) {
  return {
    ...useAction(wallet, `groupIn:${groupId}`), start: async (amount: bigint) => wallet.client?.groupIn({ groupId, amount }),
    confirmMember: async () => wallet.client?.confirmMember(groupId),
    approveRules: async (hash: string) => wallet.client?.approveRules(groupId, hash),
  };
}
export function useGroupOut(wallet: Private, groupId: string) {
  return {
    ...useAction(wallet, `groupOut:${groupId}`), start: async () => wallet.client?.groupOut(groupId),
    choose: async (choice: LeaveChoice) => wallet.client?.chooseLeave(groupId, choice),
  };
}

/** Lending XLM in the Blend test pool. `value` is read when the screen opens, after each action, and on `refresh`. */
export function useLending(wallet: Private) {
  const { client, snapshot } = wallet;
  const out = snapshot.actions.lendOut ?? null;
  const into = snapshot.actions.lendIn ?? null;
  const on = snapshot.status === "ON";
  useEffect(() => { if (on) void client?.readLending(); }, [client, on, into?.step, out?.step]);
  return {
    value: snapshot.lending, in: into, out,
    lend: async (amount: bigint) => client?.lend(amount),
    bringBack: async () => client?.lendBack(),
    refresh: async () => client?.readLending(),
    dismiss: async (which: "lendIn" | "lendOut") => client?.dismiss(which),
  };
}
