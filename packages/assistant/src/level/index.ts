/**
 * From what works now to how Sync can answer one question. Pure: no network and no clock of its own. Only the sources a
 * question needs count against it, so that an old price never blocks "how do I leave?".
 */
import { levelOf, type FactRung, type Level, type VoiceRung } from "../shapes/index.ts";

export type Source = "LEDGER" | "PRICES" | "POOL" | "RECORDS" | "RATES" | "BRIDGE";

/** What each kind of question needs. Leaving needs nothing. */
export const NEEDS = {
  LEAVE: [],
  SEND_AGAIN: [],
  RULES: ["RECORDS"],
  GROUP_HOLDS: ["LEDGER"],
  GROUP_VALUE: ["LEDGER", "PRICES"],
  MY_SHARE: ["LEDGER"],
  MY_BALANCE: ["LEDGER"],
  MY_PAYMENT: ["RECORDS", "LEDGER"],
  AGENT_WHY: ["RECORDS"],
  CAN_LEND_MORE: ["RECORDS", "LEDGER", "PRICES", "POOL"],
  CAN_COME_OUT: ["LEDGER", "POOL"],
  LENDING_RATES: ["RATES"],
  MY_DEPOSIT: ["RECORDS", "BRIDGE"],
} as const satisfies Record<string, readonly Source[]>;
export type Need = keyof typeof NEEDS;

export interface Signals {
  /** A member switched Sync off for the group or for themselves, or the operator for all. */
  readonly switchedOff: boolean;
  /** The part of today's limit that is spent, from 0 up. */
  readonly budgetUsed: number;
  readonly model: "UP" | "SLOW" | "DOWN";
  /** The sources that cannot be read now. */
  readonly down: ReadonlySet<Source>;
  /** When the figures kept from the ledger were read, or null when there are none. */
  readonly savedAt: Date | null;
}

/** Saved figures older than this are not shown at all. */
export const SAVED_FOR_MS = 24 * 3_600_000;
const SHORT_FROM = 0.8;

export interface ServiceLevel {
  readonly facts: FactRung;
  readonly voice: VoiceRung;
  readonly level: Level;
  /** What the question needs and cannot have now. */
  readonly missing: readonly Source[];
  /** Set only when saved figures are what there is. */
  readonly savedAt: Date | null;
}

function voiceOf(signals: Signals): VoiceRung {
  if (signals.switchedOff) return "OFF";
  if (signals.model === "DOWN" || signals.budgetUsed >= 1) return "FIXED";
  return signals.model === "SLOW" || signals.budgetUsed >= SHORT_FROM ? "SHORT" : "FULL";
}

export function levelFor(need: Need, signals: Signals, now: Date): ServiceLevel {
  const needs: readonly Source[] = NEEDS[need];
  const missing = needs.filter((source) => signals.down.has(source));
  let facts: FactRung = missing.length === 0 ? "ALL_FRESH" : "SOMETHING_MISSING";
  let savedAt: Date | null = null;
  if (missing.includes("LEDGER")) {
    const fresh = signals.savedAt !== null && now.getTime() - signals.savedAt.getTime() <= SAVED_FOR_MS;
    facts = fresh ? "SAVED_FIGURES" : "WORDS_ONLY";
    savedAt = fresh ? signals.savedAt : null;
  }
  const voice = voiceOf(signals);
  return { facts, voice, level: levelOf(facts, voice), missing, savedAt };
}
export * from "./steady.ts";
