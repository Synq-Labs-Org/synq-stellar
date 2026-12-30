/** LOCAL_UNIT chain with the real pipeline, kernel and Postgres: the hold on a lending agent and how an operator lifts it. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAssetAgent, type AssetPlanner } from "../../../packages/asset-agent/src/index.ts";
import { createPool } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { AssetChain, passes, UNIT } from "../../../tests/adversarial/asset-agent/fake-chain.ts";
import { operate } from "../src/agent-hold/operator.ts";
import { lift, outstanding } from "../src/agent-hold/review.ts";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
beforeEach(async () => { db = await temporaryDatabase(); });
afterEach(async () => { await db.drop(); });

async function world() {
  const chain = new AssetChain();
  const group = await chain.register(db.pool);
  const planner = (amount: bigint): AssetPlanner => ({ label: "fixed", propose: async () => ({ action: "SUPPLY", asset: "USDC", pool: chain.pools[0]!, amount: String(amount) }) });
  const lend = (amount = 10n * UNIT) => createAssetAgent({
    review: passes,
    pool: db.pool, client: chain.client(), enabled: true, agent: chain.agent, source: chain.source, maxFeeStroops: 10_000_000n,
    planner: planner(amount), retryAfterSeconds: 0, poll: { attempts: 2, intervalMs: 1 },
  }).tick(group);
  /** A supply that arrives short, so the agent holds this group. */
  const short = async (amount?: bigint) => {
    chain.shortfall = 100n;
    const { records } = await lend(amount);
    chain.shortfall = 0n;
    expect(records.at(-1)).toMatchObject({ denialCode: "POSTCONDITION_MISMATCH" });
  };
  return { chain, group, lend, short };
}
const alerts = async (groupId: string) => (await db.pool.query<{ payload: { text: string; reason?: string } }>(
  "SELECT payload FROM chat_events WHERE group_id = $1 AND kind = 'RISK_ALERT' ORDER BY seq", [groupId])).rows.map((r) => r.payload.text);
const held = async (groupId: string) => (await outstanding(db.pool, groupId)).map((m) => m.executionId);
const lifted = (groupId: string, ids: string[], pool = db.pool) =>
  lift(pool, { groupId, executionIds: ids, operator: "FIXTURE operator", reason: "The pool rounded down; we checked the ledger." });

describe("a held lending agent", () => {
  it("tells the group once what was expected and seen, and that everyone can still leave", async () => {
    const w = await world();
    await w.short();
    await w.lend();
    await w.lend();
    const said = await alerts(w.group.groupId);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/Expected: at least [0-9.]+ USDC\. Seen: [0-9.]+ USDC\./);
    expect(said[0]).toContain("will lend nothing more for this group. Everyone can still leave with their share.");
  });

  it("lends again after a lift, and a new mismatch holds it again", async () => {
    const w = await world();
    await w.short();
    expect((await w.lend(UNIT)).result).toMatchObject({ reasons: ["GROUP_QUARANTINED"] });

    const [first] = await held(w.group.groupId);
    const shown = await operate({ pool: db.pool }, ["show", w.group.groupId]);
    expect(shown).toMatch(/expected at least [0-9.]+ USDC\n {2}seen {5}[0-9.]+ USDC/);
    for (const reason of ["", "  ", "two\nlines"]) {
      await expect(lift(db.pool, { groupId: w.group.groupId, executionIds: [first!], operator: "o", reason })).rejects.toMatchObject({ code: "REQUEST_INVALID" });
    }
    await expect(lifted(w.group.groupId, ["00000000-0000-0000-0000-000000000000"])).rejects.toMatchObject({ code: "HOLD_CHANGED" });
    expect(await operate({ pool: db.pool }, ["lift", w.group.groupId, first!, "FIXTURE operator", "checked the ledger"])).toMatch(/^lifted for 1/);
    expect((await alerts(w.group.groupId)).at(-1)).toMatch(/^An operator lifted the hold on lending at \d{4}-\d\d-\d\d \d\d:\d\d UTC\. Reason: checked the ledger$/);
    await expect(db.pool.query("DELETE FROM agent_hold_reviews")).rejects.toThrow();

    const after = await w.lend(2n * UNIT);
    expect(after.records.at(-1)).toMatchObject({ state: "RECONCILED" });

    await w.short(3n * UNIT);
    const [second] = await held(w.group.groupId);
    expect(second).not.toBe(first);
    expect((await w.lend(UNIT)).result).toMatchObject({ reasons: ["GROUP_QUARANTINED"] });
    expect(await alerts(w.group.groupId)).toHaveLength(3);
  });

  it("refuses to lift when a new mismatch arrived after the operator looked", async () => {
    const w = await world();
    await w.short();
    const seen = await held(w.group.groupId);
    await lifted(w.group.groupId, seen);
    await w.short(2n * UNIT);
    // The old ids are already reviewed: saying so again changes nothing, and the new mismatch still holds.
    expect(await lifted(w.group.groupId, seen)).toMatchObject({ already: true });
    expect(await held(w.group.groupId)).toHaveLength(1);
    await expect(lifted(w.group.groupId, [...seen, "00000000-0000-0000-0000-000000000000"])).rejects.toMatchObject({ code: "HOLD_CHANGED" });
  });

  it("lifts one group only", async () => {
    const a = await world(), b = await world();
    await a.short();
    await b.short();
    const theirs = await held(b.group.groupId);
    await expect(lifted(a.group.groupId, theirs)).rejects.toMatchObject({ code: "HOLD_CHANGED" });
    await lifted(a.group.groupId, await held(a.group.groupId));
    expect(await held(b.group.groupId)).toEqual(theirs);
    expect((await b.lend(UNIT)).result).toMatchObject({ reasons: ["GROUP_QUARANTINED"] });
    expect(await alerts(b.group.groupId)).toHaveLength(1);
  });

  it("leaves a stopped agent and a paused group exactly as they were", async () => {
    for (const stop of ["agentRevoked", "paused"] as const) {
      const w = await world();
      await w.short();
      w.chain[stop] = true;
      await lifted(w.group.groupId, await held(w.group.groupId));
      const sent = w.chain.sent.length;
      expect((await w.lend(UNIT)).result).toEqual({ outcome: "STOPPED" });
      expect(w.chain.sent).toHaveLength(sent);
    }
  });

  it("records one review when two operators lift at once", async () => {
    const w = await world();
    await w.short();
    const ids = await held(w.group.groupId);
    const second = createPool(`${db.url}?application_name=second-operator`);
    try {
      const both = await Promise.all([lifted(w.group.groupId, ids), lifted(w.group.groupId, ids, second)]);
      expect(both.map((r) => r.already).sort()).toEqual([false, true]);
    } finally {
      await second.end();
    }
    expect((await db.pool.query("SELECT 1 FROM agent_hold_reviews")).rowCount).toBe(1);
    expect(await alerts(w.group.groupId)).toHaveLength(2);
  });
});

it("is reached by the command line only, and nothing in the workers or the agent lifts a hold", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  // Installed packages hold millions of entries: they are not walked at all.
  const under = (folder: string): string[] => readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) =>
    entry.name === "node_modules" ? [] : entry.isDirectory() ? under(join(folder, entry.name)) : [join(folder, entry.name)]);
  const files = ["apps", "packages", "workers"].flatMap(under)
    .filter((f) => f.endsWith(".ts") && !f.includes("/test/") && !f.startsWith("apps/api/src/agent-hold"));
  expect(files).toContain("workers/execution/src/main.ts");
  expect(files.filter((f) => /agent-hold\/|INSERT INTO agent_hold_reviews/.test(readFileSync(join(root, f), "utf8").replace(/\(apps\/api\/src\/agent-hold\)/g, "")))).toEqual([]);
});
