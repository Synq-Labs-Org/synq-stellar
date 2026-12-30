/** Whether the upkeep job is doing its work, from what it recorded. Readable while the worker itself is down. */
import { DEFAULT_LEDGER_MS } from "@sync-stellar/domain";
import { ledgersPerDay } from "./plan.ts";
import type { UpkeepConfig } from "./upkeep-config.ts";
import type { StoredHealth } from "./upkeep-store.ts";

/** A member's sponsored call starts paying rent of its own below this. */
const SOON_DAYS = 30;

export interface Health {
  readonly ok: boolean;
  /** One line each, for a log, a terminal or a status page. */
  readonly problems: readonly string[];
}

export function upkeepHealth(
  stored: StoredHealth, config: Pick<UpkeepConfig, "enabled" | "send" | "minIntervalHours">, now: Date,
  ledgerMs: number = DEFAULT_LEDGER_MS,
): Health {
  if (!config.enabled || !config.send) {
    return { ok: false, problems: [`upkeep is ${config.enabled ? "a dry run" : "off"}: no lifetime is being extended`] };
  }
  const problems: string[] = [];
  const hours = (at: Date) => Math.floor((now.getTime() - at.getTime()) / 3_600_000);
  if (!stored.lastGoodRunAt) problems.push("upkeep has never finished a run without an alarm");
  else if (hours(stored.lastGoodRunAt) >= 2 * config.minIntervalHours) {
    problems.push(`upkeep has not finished a run without an alarm for ${hours(stored.lastGoodRunAt)} hours`);
  }
  if (stored.lastRun?.alarm) problems.push(`the last run raised ${stored.lastRun.alarm}`);
  const soonest = stored.soonestExit;
  if (soonest) {
    // What was left when it was read, less the time that has passed since.
    const left = soonest.remaining - (now.getTime() - soonest.observedAt.getTime()) / ledgerMs;
    const day = ledgersPerDay(ledgerMs);
    if (left < SOON_DAYS * day) {
      problems.push(`an entry an exit needs has ${Math.max(0, Math.floor(left / day))} days left: ${soonest.label}`);
    }
  }
  return { ok: problems.length === 0, problems };
}
