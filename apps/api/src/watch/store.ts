/**
 * What was said is remembered in the same transaction as the card that said it, under the group's row lock. So a
 * crash leaves both or neither, and two copies of the API cannot say the same thing.
 */
import { REVIEWED_COINS } from "@sync-stellar/schemas";
import type { PoolClient } from "pg";
import { watchAlertSchema } from "@sync-stellar/schemas";
import { iso, STAGES, endDates, type Facts, type Seen } from "./observe.ts";
import type { GroupReading } from "./types.ts";

/** A second reading counts only this long after the first, and a first one is forgotten when nothing follows it. */
const APART_SECS = 30;
const FORGOTTEN_SECS = 900;

export interface Episode { readonly id: string; readonly kind: string; readonly subject: string; readonly stage: number; readonly since: number; readonly facts: Facts }

/** Where a notice is about Sync itself and not about a group, the group is null and nothing is posted to a chat. */
type About = string | null;
const scope = (group: About) => group ?? "SYNC";

export async function openEpisodes(db: PoolClient, group: About): Promise<Episode[]> {
  const { rows } = await db.query<{ id: string; kind: string; subject: string; stage: number; since: Date; facts: Facts }>(
    "SELECT id, kind, subject, stage, since, facts FROM watch_episodes WHERE group_id IS NOT DISTINCT FROM $1 AND closed_at IS NULL ORDER BY since, id",
    [group]);
  return rows.map((r) => ({ ...r, since: r.since.getTime() / 1000 }));
}

async function post(db: PoolClient, group: About, kind: string, phase: "OPEN" | "OVER", since: number, at: number, card: Record<string, unknown>, id: string) {
  if (group === null) return;
  // A card that does not read as one is never written: better an error here than a line nobody can read.
  const payload = watchAlertSchema.parse({ ...card, alert: kind, phase, since: iso(since), at: iso(at) });
  await db.query("SELECT append_system_event($1, 'WATCH_ALERT', $2::jsonb, $3)", [group, JSON.stringify(payload), `watch-${phase.toLowerCase()}:${id}`]);
}

const forget = (db: PoolClient, group: About, kind: string, subject: string) =>
  db.query("DELETE FROM watch_pending WHERE scope = $1 AND kind = $2 AND subject = $3", [scope(group), kind, subject]);

/** The moment of the first reading once enough of them agree, and null until then. */
async function confirmed(db: PoolClient, group: About, seen: Seen, direction: "OPEN" | "CLOSE"): Promise<number | null> {
  if (seen.needs === 1) return seen.since ?? seen.mark;
  const key = [scope(group), seen.kind, seen.subject] as const;
  const { rows: [first] } = await db.query<{ direction: string; first_mark: string; last_mark: string }>(
    "SELECT direction, first_mark, last_mark FROM watch_pending WHERE scope = $1 AND kind = $2 AND subject = $3", [...key]);
  if (!first || first.direction !== direction || seen.mark < Number(first.first_mark) || seen.mark - Number(first.last_mark) > FORGOTTEN_SECS) {
    await db.query(
      `INSERT INTO watch_pending (scope, kind, subject, direction, first_mark, last_mark) VALUES ($1,$2,$3,$4,$5,$5)
       ON CONFLICT (scope, kind, subject) DO UPDATE SET direction = $4, first_mark = $5, last_mark = $5`, [...key, direction, seen.mark]);
    return null;
  }
  if (seen.mark - Number(first.first_mark) < APART_SECS) {
    await db.query("UPDATE watch_pending SET last_mark = greatest(last_mark, $4) WHERE scope = $1 AND kind = $2 AND subject = $3", [...key, seen.mark]);
    return null;
  }
  await forget(db, group, seen.kind, seen.subject);
  return seen.since ?? Number(first.first_mark);
}

async function insert(db: PoolClient, group: About, kind: string, subject: string, stage: number, since: number, mark: number, facts: Facts): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO watch_episodes (group_id, kind, subject, stage, since, opened_mark, facts) VALUES ($1,$2,$3,$4,to_timestamp($5),$6,$7)
     ON CONFLICT DO NOTHING RETURNING id`, [group, kind, subject, stage, since, mark, JSON.stringify(facts)]);
  return rows[0]?.id ?? null;
}
const close = (db: PoolClient, id: string, ended: "OVER" | "SUPERSEDED") =>
  db.query("UPDATE watch_episodes SET closed_at = now(), ended = $2 WHERE id = $1 AND closed_at IS NULL", [id, ended]);

/** One thing seen, against what is already open: say it starts, say it is over, or say nothing. */
export async function step(db: PoolClient, group: About, seen: Seen, open: readonly Episode[]): Promise<void> {
  if (seen.said === "UNKNOWN") return;
  const found = open.find((e) => e.kind === seen.kind && e.subject === seen.subject);
  // Nothing to change. A first reading of the opposite is dropped, so that two readings must follow each other.
  if ((seen.said === "TRUE") === (found !== undefined)) {
    await forget(db, group, seen.kind, seen.subject);
    return;
  }
  const first = await confirmed(db, group, seen, found ? "CLOSE" : "OPEN");
  if (first === null) return;
  if (found) {
    await close(db, found.id, "OVER");
    await post(db, group, seen.kind, "OVER", found.since, seen.mark, seen.over?.(found.facts) ?? {}, found.id);
    return;
  }
  const { facts, card } = seen.open!();
  const id = await insert(db, group, seen.kind, seen.subject, 0, first, seen.mark, facts);
  if (id) await post(db, group, seen.kind, "OPEN", first, seen.mark, card, id);
}

/** End dates: said at 14, 3 and 1 days and once passed, each once, and over only when the date itself is gone. */
export async function endings(db: PoolClient, group: string, reading: GroupReading, open: readonly Episode[]): Promise<void> {
  const dates = endDates(reading);
  const { rows: said } = await db.query<{ subject: string; stage: number }>(
    "SELECT subject, stage FROM watch_episodes WHERE group_id = $1 AND kind = 'ENDING' AND subject = ANY($2)", [group, dates.map((d) => d.subject)]);
  for (const date of dates) {
    if (date.stage === null) continue;
    const base = { kind: "ENDING" as const, subject: date.subject, needs: 2 as const, mark: reading.closeSecs };
    // Already said as near as this or nearer, so a clock that goes back never says a farther one again.
    if (said.some((s) => s.subject === date.subject && s.stage <= date.stage!)) continue;
    const first = await confirmed(db, group, { ...base, said: "TRUE" }, "OPEN");
    if (first === null) continue;
    for (const earlier of open.filter((e) => e.kind === "ENDING" && e.subject === date.subject)) await close(db, earlier.id, "SUPERSEDED");
    const facts = { what: date.what, stage: STAGES[date.stage as keyof typeof STAGES], end: date.end };
    const id = await insert(db, group, "ENDING", date.subject, date.stage, first, reading.closeSecs, facts);
    if (id) await post(db, group, "ENDING", "OPEN", first, reading.closeSecs, { what: facts.what, stage: facts.stage, endsAt: iso(date.end) }, id);
  }
  const rules = reading.active;
  if (!rules) return;
  for (const old of open.filter((e) => e.kind === "ENDING" && !dates.some((d) => d.subject === e.subject))) {
    const base = { kind: "ENDING" as const, subject: old.subject, needs: 2 as const, mark: reading.closeSecs };
    if (await confirmed(db, group, { ...base, said: "FALSE" }, "CLOSE") === null) continue;
    await close(db, old.id, "OVER");
    const stopped = old.facts.what === "AGENT" && rules.agentRevoked;
    await post(db, group, "ENDING", "OVER", old.since, reading.closeSecs, {
      what: old.facts.what, stage: old.facts.stage, endsAt: iso(Number(old.facts.end)),
      ...(stopped ? { over: "AGENT_STOPPED" } : { over: "REPLACED", newEndsAt: iso(rules.expiresAt) }),
    }, old.id);
  }
}

const units = (atoms: bigint): string => {
  if (atoms < 0n) return `-${units(-atoms)}`;
  const part = (atoms % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return `${atoms / 10_000_000n}${part ? `.${part}` : ""}`;
};

/**
 * A move that did not turn out as expected holds the agent, and the agent's own process tells the group. Where that
 * line is missing this writes it, with the same words and the same key, so there is never a second one. The words are
 * a copy of packages/asset-agent's: a test holds the two together.
 */
export async function tellHeld(db: PoolClient, group: string): Promise<void> {
  const { rows } = await db.query<{
    id: string; asset: string | null; usdc: string | null; kind: string; min: string | null;
    observed: { vaultEffect?: string | null; nonceConsumed?: boolean } | null;
  }>(
    `SELECT e.id, e.kind, p.body->>'asset' AS asset, a.usdc, COALESCE(p.body->>'minEffect', e.expected->'request'->'ticket'->>'minEffect') AS min,
            e.effect->'observed' AS observed
       FROM executions e JOIN plans p ON p.id = e.plan_id AND p.group_id = e.group_id LEFT JOIN asset_groups a ON a.group_id = e.group_id
      WHERE e.group_id = $1 AND e.kind IN ('AGENT_EXECUTE','ASSET_AGENT') AND e.denial_code = 'POSTCONDITION_MISMATCH'
        AND NOT EXISTS (SELECT 1 FROM agent_hold_reviews r WHERE r.execution_id = e.id)
        AND NOT EXISTS (SELECT 1 FROM chat_events c WHERE c.group_id = e.group_id AND c.actor = 'system' AND c.client_key = 'agent-held:' || e.id)
      ORDER BY e.updated_at, e.id`, [group]);
  for (const row of rows) {
    const name = row.kind === "AGENT_EXECUTE" ? "USDC" : row.asset !== row.usdc ? "XLM" : row.usdc === REVIEWED_COINS.EURC.contract ? "EURC" : "USDC";
    const expected = row.min === null ? "an amount that was not recorded" : `at least ${units(BigInt(row.min))} ${name}`;
    const seen = !row.observed ? "the network recorded the move as failed"
      : `${row.observed.vaultEffect == null ? "no amount could be read back" : `${units(BigInt(row.observed.vaultEffect))} ${name}`}`
        + (row.observed.nonceConsumed === false ? ", and the permission for the move was not marked as used" : "");
    const text = `A move of the lending agent did not turn out as expected. Expected: ${expected}. Seen: ${seen}. `
      + "The agent will lend nothing more for this group. Everyone can still leave with their share.";
    await db.query("SELECT append_system_event($1, 'RISK_ALERT', $2::jsonb, $3)", [group, JSON.stringify({ text, expected, seen }), `agent-held:${row.id}`]);
  }
}
