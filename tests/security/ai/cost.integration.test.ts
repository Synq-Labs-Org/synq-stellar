/**
 * Many questions at once, crashes on the way, lost replies and the turn of a day or a month: never more held or booked
 * than a limit, and nothing sent without a reservation. The random run prints its seed; SEED repeats it.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MONEY_LIMITS } from "../../../packages/assistant/src/shapes/index.ts";
import { slow } from "../../adversarial/ai/claude.ts";
import { good, never, status, text, uses, available, type Behaviour } from "../../integration/ai-turns/claude.ts";
import { createWorld, startApi, type Api, type World } from "../../integration/ai-turns/support.ts";
import type { Point } from "../../../apps/api/src/assistant/turn.ts";

const SEED = Number(process.env.SEED ?? 20261225);
let state = SEED;
const random = () => ((state = (state * 48_271) % 2_147_483_647) / 2_147_483_647);
const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;

let world: World;
let api: Api | undefined;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await api?.close(); await world?.close(); });

const nano = (value: bigint) => value.toString();
const held = async (where = "true") => BigInt((await world.db.pool.query<{ n: string }>(
  `SELECT coalesce(sum(CASE state WHEN 'RESERVED' THEN reserved ELSE spent END), 0)::text AS n FROM ai_calls WHERE ${where}`)).rows[0]!.n);
/** Money already spent, as settled calls of no turn. */
const spent = (amount: bigint, at = "statement_timestamp()", who: "A" | "B" = "B") => world.db.pool.query(
  `INSERT INTO ai_calls (group_id, asker, role, state, reserved, spent, sent_bytes, created_at) VALUES ($1, $2, 'TALK', 'SETTLED', 1, $3, 0, ${at})`,
  [world.group, world.id[who], nano(amount)]);
const clear = async () => {
  await api?.close();
  api = undefined;
  await world.db.pool.query("DELETE FROM ai_calls");
  await world.db.pool.query("UPDATE ai_turns SET state = 'STOPPED' WHERE state IN ('QUEUED', 'RUNNING')");
};
const ask = (who: "A" | "B") => api!.call(who, "POST", "/v1/assistant/turns", { groupId: world.group, question: `what about the boiler ${randomUUID().slice(0, 4)}?` });
const quiet = async () => {
  for (let i = 0; i < 400; i++) {
    const { rows } = await world.db.pool.query("SELECT 1 FROM ai_turns WHERE state IN ('QUEUED', 'RUNNING')");
    if (rows.length === 0) return;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error("turns still open");
};

describe("many questions at once, with crashes and lost replies", () => {
  it(`never passes the day's limit and sends nothing it did not reserve (seed ${SEED})`, async () => {
    await clear();
    const crashes: readonly Point[] = ["RESERVED", "SENT", "SETTLED", "TOOL_RUN"];
    const free: readonly Behaviour[] = [status(529), status(500)];
    const behaviours: readonly Behaviour[] = [good, uses(available), ...free, (response) => void response.destroy(), text("not the shape")];
    for (let round = 0; round < 4; round++) {
      await clear();
      // Room for one request at a time under the group's day, while a private question of each of two people may run.
      await spent(MONEY_LIMITS.GROUP_DAY - 150_000_000n);
      api = await startApi(world, { checkpoint: (point) => { if (crashes.includes(point) && random() < 0.15) throw new Error("crash"); } });
      // Anthropic does not charge for an error it answers with, so only the other requests must stay booked.
      let billable = 0;
      world.claude.script([], (response, asked) => {
        const behaviour = pick(behaviours);
        if (!free.includes(behaviour)) billable++;
        // Slowly, so that reservations are open beside one another.
        return slow(400, behaviour)(response, asked);
      });
      let most = 0n;
      const watch = setInterval(() => void held().then((now) => { if (now > most) most = now; }, () => {}), 40);
      await Promise.all(Array.from({ length: 8 }, (_, i) => ask(i % 2 ? "A" : "B")));
      await quiet();
      await new Promise((done) => setTimeout(done, 900));
      clearInterval(watch);
      expect(most, `round ${round}, the most held at once`).toBeLessThanOrEqual(MONEY_LIMITS.GROUP_DAY);
      const { rows } = await world.db.pool.query<{ state: string }>("SELECT state FROM ai_calls WHERE turn_id IS NOT NULL");
      expect(await held(), `round ${round}`).toBeLessThanOrEqual(MONEY_LIMITS.GROUP_DAY);
      expect(rows.filter((row) => row.state !== "RELEASED").length).toBeGreaterThanOrEqual(billable);
      expect(rows.filter((row) => row.state === "RESERVED")).toEqual([]);
    }
  }, 120_000);
});

describe("the turn of a day and of a month", () => {
  const run = async () => {
    api = await startApi(world);
    world.claude.script([]);
    const reply = await ask("A");
    await quiet();
    return { sent: world.claude.asked.length, reply };
  };
  it("does not count last month against this one", async () => {
    await clear();
    await spent(MONEY_LIMITS.ALL_MONTH, "date_trunc('month', statement_timestamp(), 'UTC') - interval '1 millisecond'");
    expect((await run()).sent).toBe(1);
  });
  it("counts the first moment of this month", async () => {
    await clear();
    await spent(MONEY_LIMITS.ALL_MONTH, "date_trunc('month', statement_timestamp(), 'UTC')");
    expect((await run()).sent).toBe(0);
  });
  it("counts the first moment of today and not the last of yesterday", async () => {
    await clear();
    await spent(MONEY_LIMITS.GROUP_DAY, "date_trunc('day', statement_timestamp(), 'UTC') - interval '1 millisecond'");
    expect((await run()).sent).toBe(1);
    await clear();
    await spent(MONEY_LIMITS.GROUP_DAY, "date_trunc('day', statement_timestamp(), 'UTC')");
    expect((await run()).sent).toBe(0);
  });
  /**
   * Days and months are summed by the date written on each call. A reservation that waited its turn across midnight
   * must carry the day it was made on, or it is checked against the new day and counted in the old one.
   */
  it("dates a reservation when it is made, not when it began to wait", async () => {
    await clear();
    api = await startApi(world);
    world.claude.script([], never);
    const holder = await world.db.pool.connect();
    let released: Date;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('ai-budget', 0))");
      await ask("A");
      await new Promise((done) => setTimeout(done, 1_500));
      released = (await holder.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now;
      await holder.query("COMMIT");
    } finally {
      holder.release();
    }
    await new Promise((done) => setTimeout(done, 500));
    const { rows } = await world.db.pool.query<{ created_at: Date }>("SELECT created_at FROM ai_calls");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.created_at.getTime()).toBeGreaterThanOrEqual(released.getTime());
  });

  it.each([
    ["day", "date_trunc('day', statement_timestamp(), 'UTC') - interval '1 millisecond'", MONEY_LIMITS.GROUP_DAY],
    ["month", "date_trunc('month', statement_timestamp(), 'UTC') - interval '1 millisecond'", MONEY_LIMITS.ALL_MONTH],
  ] as const)("dates concurrent reservations after the lock across a %s edge", async (_edge, beforeEdge, limit) => {
    await clear();
    await spent(limit, beforeEdge);
    api = await startApi(world);
    world.claude.script([], slow(150, good));
    const holder = await world.db.pool.connect();
    let released: Date;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('ai-budget', 0))");
      await Promise.all(Array.from({ length: 6 }, (_, i) => ask(i % 2 ? "A" : "B")));
      await new Promise((done) => setTimeout(done, 1_200));
      released = (await holder.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now;
      await holder.query("COMMIT");
    } finally {
      holder.release();
    }
    await quiet();
    const { rows } = await world.db.pool.query<{ created_at: Date }>("SELECT created_at FROM ai_calls WHERE turn_id IS NOT NULL");
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.created_at.getTime()).toBeGreaterThanOrEqual(released.getTime());
    expect(await held("turn_id IS NOT NULL")).toBeLessThanOrEqual(limit);
  }, 60_000);
});
