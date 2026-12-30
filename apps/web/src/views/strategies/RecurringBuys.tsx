import type { ReactNode } from "react";
import { usdc } from "../../lib/amount.ts";
import { dateTime } from "../../lib/network.ts";
import type { Status } from "../../lib/status.ts";
import { Facts, Section, StatusTag } from "../../ui/components.tsx";
import { DeveloperLiquidity, Hash, Loaded, words } from "../../ui/strategies/parts.tsx";
import type { Resource, Schedule } from "../../ui/strategies/types.ts";
import { tokens } from "./Holdings.tsx";

const SLOT: Record<Schedule["history"][number]["state"], [Status, string]> = {
  CLAIMED: ["submitted", "Pending"], FILLED: ["confirmed", "Bought"], FAILED: ["failed", "Failed"], SKIPPED: ["pending", "Skipped"],
};

const STATUS: Record<Schedule["status"], string> = {
  PROPOSED: "Waiting for approvals", ACTIVE: "Active", STOPPED: "Stopped", CANCELLED: "Cancelled", COMPLETED: "Completed", EXPIRED: "Expired",
};

/** The server's codes in words; an unlisted one is shown as it reads. */
const WHY: Record<string, string> = {
  STOPPED_BY_MEMBER: "A member stopped it", MEMBERS_CHANGED: "The members of the group changed", MANDATE_PAUSED: "The mandate is paused",
  MANDATE_CHANGED: "The mandate was replaced", MANDATE_EXPIRED: "The mandate expired", AGENT_REVOKED: "The agent's authority was revoked",
  ALL_SLOTS_DONE: "Every purchase has had its turn", BUDGET_EXHAUSTED: "The budget is used up", MISSED: "Missed its time",
  PRICE_IMPACT: "The price was further off than the approved slip", PRICE_OFF_ORACLE: "The pool price was too far from the market price",
};
export const why = (code: string): string => WHY[code] ?? words(code);

export function every(seconds: number): string {
  const [size, unit] = seconds % 86_400 === 0 ? [86_400, "day"] as const : seconds % 3600 === 0 ? [3600, "hour"] as const
    : seconds % 60 === 0 ? [60, "minute"] as const : [1, "second"] as const;
  return seconds === size ? `every ${unit}` : `every ${seconds / size} ${unit}s`;
}

const TILE: Record<Schedule["history"][number]["state"], string> = { CLAIMED: "…", FILLED: "✓", FAILED: "✕", SKIPPED: "–" };
const MOST_TILES = 20;

/** The purchases at a glance. Decoration: the list under it says the same in words. */
function Slots({ schedule: s }: { schedule: Schedule }) {
  if (s.slots > MOST_TILES) return null;
  // Only a buy that can still run has purchases to come, which are dashed.
  const open = s.status === "ACTIVE" || s.status === "PROPOSED";
  return (
    <div className="slots" aria-hidden="true">
      {Array.from({ length: s.slots }, (_, slot) => {
        const state = s.history.find((h) => h.slot === slot)?.state;
        return <span key={slot} className={state ? `slot ${state.toLowerCase()}` : open ? "slot to-come" : "slot"}>{state && TILE[state]}</span>;
      })}
    </div>
  );
}

/** What a member can do here: per recurring buy, and to propose a new one. Absent when nothing can be done. */
export interface RecurringControls {
  card: (schedule: Schedule) => ReactNode;
  footer: ReactNode;
}

export function RecurringBuys({ resource, onRetry, controls }: { resource: Resource<Schedule[]>; onRetry?: () => void; controls?: RecurringControls }) {
  return (
    <Section title="Recurring buys">
      <Loaded resource={resource} what="Recurring buys" onRetry={onRetry}>
        {(schedules, origin) => (
          <>
            {schedules.length === 0 && <p className="pad muted">No recurring buy is set up.</p>}
            {schedules.map((s) => (
              <article key={s.id} aria-label={`Recurring buy of ${s.token.symbol}`} className={s.status === "PROPOSED" ? "strategy proposed" : "strategy"}>
                <div className="row">
                  <span className="grow"><strong>{usdc(s.amountPerSlotAtoms)} of {s.token.symbol}, {every(s.periodSecs)}</strong></span>
                  {s.developerLiquidity && <DeveloperLiquidity />}
                  <span className="tag">{STATUS[s.status]}</span>
                </div>
                <Slots schedule={s} />
                <Facts items={[
                  ["Spent of budget", `${usdc(s.spentAtoms)} of ${usdc(s.budgetAtoms)}`],
                  ["Purchases planned", String(s.slots)],
                  ["Next window", s.status !== "ACTIVE" || s.nextOpensAt === null ? "None" : dateTime(s.nextOpensAt * 1000)],
                  ...(s.reason ? [["Stopped because", why(s.reason)] as const] : []),
                ]} />
                {s.history.map((h) => (
                  <div className="row" key={h.slot}>
                    <StatusTag status={SLOT[h.state][0]} label={SLOT[h.state][1]} />
                    <span className="grow">
                      Purchase {h.slot + 1}
                      {h.receivedAtoms !== null && `, received ${tokens(h.receivedAtoms, s.token)}`}
                      {h.reason && <span className="muted"> {why(h.reason)}</span>}
                    </span>
                    {h.txHash && <Hash hash={h.txHash} origin={origin} />}
                  </div>
                ))}
                {controls?.card(s)}
              </article>
            ))}
            {schedules.length > 0 && <p className="pad muted">A missed purchase is not made up later.</p>}
            {controls?.footer}
          </>
        )}
      </Loaded>
    </Section>
  );
}
