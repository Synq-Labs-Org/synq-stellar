import { randomUUID } from "node:crypto";
import { Address, type xdr } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Refusal } from "@sync-stellar/domain";
import { createGoalKeeper } from "../src/keeper.ts";
import { goalWorld, NOW, type GoalWorld } from "./world.ts";

let world: GoalWorld;
beforeAll(async () => { world = await goalWorld(); });
afterAll(async () => { await world.drop(); });
beforeEach(async () => {
  await world.pool.query("DELETE FROM executions; DELETE FROM goal_operations; DELETE FROM goals");
  Object.assign(world.ledger, { now: NOW });
});

/** A worker whose sends are only written down. `stuck` are accounts that cannot receive. */
function worker(stuck: Set<string>, sends: string[], outcome: "CONFIRMED" | "FAILED" = "CONFIRMED") {
  return createGoalKeeper({
    pool: world.pool, client: null as never, signer: { publicKey: "G", signEnvelope: async () => { throw new Error("unused"); } } as never,
    goals: world.service, maxFeeStroops: 1n, retryAfterSeconds: 60,
    async probe(fn: string, args: xdr.ScVal[]) {
      const member = fn === "send_back" ? Address.fromScVal(args[1]!).toString() : null;
      if (member && stuck.has(member)) throw new Refusal("READ_FAILED", { error: "trustline missing" });
    },
    pipeline: {
      reconcileById: async () => null as never,
      async run(input) {
        sends.push(input.actionKey);
        await world.pool.query("INSERT INTO executions (id, action_key, group_id, kind, state, expected) VALUES ($1, $2, $3, $4, $5, '{}')",
          [randomUUID(), input.actionKey, input.groupId ?? null, input.kind, outcome]);
        return { state: outcome, txHash: null, denialCode: null } as never;
      },
    },
  });
}
const past = async () => { world.ledger.now = NOW + 2000; };

describe("the goal worker", () => {
  it("pays no fee and gives up no turn for a giver who cannot receive, and serves the others", async () => {
    const stuck = await world.made();
    world.gives(stuck.goalId, "bo", 10n);
    world.gives(stuck.goalId, "cy", 20n);
    const cancelled = await world.made({ title: "Two" });
    world.gives(cancelled.goalId, "cy", 30n);
    world.ledger.goals.get(cancelled.goalId)!.state = "CANCELLED";
    const full = await world.made({ title: "Three" });
    world.gives(full.goalId, "ada", 1_000_000n);
    await world.service.list(world.users.ada!.id, world.groupId);
    await past();
    const sends: string[] = [];
    const bo = world.users.bo!.account, cy = world.users.cy!.account;
    const keeper = worker(new Set([bo]), sends);
    for (let i = 0; i < 3; i += 1) await keeper.tick();
    expect(sends.filter((s) => s.includes(bo))).toEqual([]);
    expect(sends).toContain(`goal:${stuck.goalId}:send_back:${cy}:0`);
    expect(sends).toContain(`goal:${cancelled.goalId}:send_back:${cy}:0`);
    expect(sends).toContain(`goal:${full.goalId}:pay:0`);
  });

  it("waits longer after each failed send", async () => {
    const goal = await world.made();
    world.gives(goal.goalId, "ada", 1_000_000n);
    const sends: string[] = [];
    const keeper = worker(new Set(), sends, "FAILED");
    const age = (seconds: number) => world.pool.query("UPDATE executions SET updated_at = now() - make_interval(secs => $1)", [seconds]);
    await keeper.tick();
    await keeper.tick();
    expect(sends.length).toBe(1);
    await age(61);
    await keeper.tick();
    expect(sends.length).toBe(2);
    await age(61);
    await keeper.tick();
    expect(sends.length).toBe(2);
    await age(121);
    await keeper.tick();
    expect(sends.length).toBe(3);
  });

  it("never sends again while an earlier send has no answer, and drops a goal whose creation can no longer land", async () => {
    const goal = await world.made();
    world.gives(goal.goalId, "ada", 1_000_000n);
    await world.pool.query("INSERT INTO executions (id, action_key, group_id, kind, state, expected) VALUES ($1, $2, $3, 'GOAL_PAY', 'UNKNOWN', '{}')",
      [randomUUID(), `goal:${goal.goalId}:pay:0`, world.groupId]);
    const lost = await world.made({ title: "Never signed" });
    world.ledger.goals.delete(lost.goalId);
    const sends: string[] = [];
    await worker(new Set(), sends).tick();
    expect(sends).toEqual([]);
    const { rows } = await world.pool.query("SELECT state FROM goals WHERE id = $1", [lost.goalId]);
    expect(rows[0]!.state).toBe("DROPPED");
  });
});
