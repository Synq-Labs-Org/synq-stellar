/**
 * A rules form that somebody has typed into, kept so that a reload does not lose it: for that person and group, in this
 * tab's session only. Words and figures of the form only, never a passkey answer or anything signed. It goes once it was
 * sent, discarded or signed out, and when the rules in force are no longer those it was typed against.
 */
import { useEffect, useState } from "react";
import { z } from "zod";
import type { Draft } from "./asset-groups-rules.ts";
import { useOperations, type TrackedOperation } from "./operations.ts";
import type { OptionMeta } from "./option-rules.ts";

export const TYPED_CLEARED = "The group's rules changed, so what you had typed was cleared.";
const PREFIX = "sync.rules-typed:";
/** The titles a proposal of rules is signed under. */
const PROPOSALS = ["Propose new rules", "Propose the first rules"];

const coinDraft = z.strictObject({ maxAction: z.string(), period: z.string(), budget: z.string(), keep: z.string(), expenseOp: z.string(), expensePeriod: z.string() });
const coin = z.enum(["USDC", "XLM", "EURC"]);
const text = z.string();
const draftSchema: z.ZodType<Draft> = z.strictObject({
  // A form kept from before there was a euro holds nothing for it.
  coins: z.strictObject({ USDC: coinDraft, XLM: coinDraft, EURC: coinDraft.default({ maxAction: "0", period: "0", budget: "0", keep: "0", expenseOp: "0", expensePeriod: "0" }) }),
  pools: z.array(z.strictObject({ pool: text, coin, most: text })),
  payee: text, days: text, agentDays: text, terms: text,
  price: z.strictObject({
    on: z.boolean(), haircut: text, divergence: text, minRate: text, maxRate: text, opPct: text, opMost: text, memberPct: text,
    memberMost: text, periodPct: text, periodMost: text, life: text, xlmMin: text, xlmMax: text,
  }),
});
const typedSchema = z.strictObject({
  /** The hash of the rules in force it was typed against, or "none". */
  rules: z.string(),
  at: z.string(),
  draft: draftSchema,
  /** What an options card said about it, so that its warning is not lost with the page. */
  option: z.strictObject({ coin: z.enum(["USDC", "XLM"]), name: text, worst: text, morePower: z.boolean(), hash: text.nullable() }).optional(),
});
export interface Typed { rules: string; at: string; draft: Draft; option?: OptionMeta | undefined }

const keyOf = (groupId: string, member: string) => `${PREFIX}${member}:${groupId}`;
const remove = (key: string) => { try { sessionStorage.removeItem(key); } catch { /* nothing was kept */ } };
function load(key: string): Typed | null {
  try {
    const read = typedSchema.safeParse(JSON.parse(sessionStorage.getItem(key) ?? "null"));
    return read.success ? read.data : null;
  } catch { return null; }
}
/** Accepted by the server and not failed. Until then it stays, so that a refusal or a lost answer loses nothing. */
const sentSince = (operations: readonly TrackedOperation[], at: string): boolean => operations.some((o) =>
  PROPOSALS.includes(o.subject ?? "") && o.at >= at && o.executionId !== null && o.transaction?.finality !== "FAILED");

export function forgetTypedRules(): void {
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(PREFIX)) sessionStorage.removeItem(key);
  } catch { /* nothing was kept */ }
}

/**
 * `rules` is the hash in force, "none" where there are no rules yet, and null while that is not known: then nothing is
 * restored or thrown away. `onGone` is told when what was kept stopped counting, so that the form lets go of it too.
 */
export function useTypedRules(groupId: string, member: string, rules: string | null, onGone: () => void) {
  const key = keyOf(groupId, member);
  const operations = useOperations(groupId);
  const [cleared, setCleared] = useState(false);
  const known = rules !== null && member !== "";
  useEffect(() => {
    if (!known) return;
    const found = load(key);
    if (!found) return;
    if (sentSince(operations, found.at)) { remove(key); return onGone(); }
    if (found.rules !== rules) { remove(key); setCleared(true); onGone(); }
  }, [key, rules, known, operations.map((o) => `${o.operationId}:${o.executionId}:${o.transaction?.finality}`).join()]);

  return {
    /** The rules changed under something typed, which is gone. */
    cleared,
    /** What was kept and still counts. */
    read: (): Typed | null => {
      if (!known) return null;
      const found = load(key);
      return found && found.rules === rules && !sentSince(operations, found.at) ? found : null;
    },
    keep: (draft: Draft, option?: OptionMeta | null) => {
      if (!known) return;
      setCleared(false);
      try {
        sessionStorage.setItem(key, JSON.stringify({ rules, at: new Date().toISOString(), draft, ...(option ? { option } : {}) } satisfies Typed));
      } catch { /* memory only */ }
    },
    drop: () => { remove(key); setCleared(false); },
  };
}
