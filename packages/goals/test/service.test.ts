import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GOAL_COINS } from "../src/terms.ts";
import { address, goalWorld, NOW, type GoalWorld } from "./world.ts";

let world: GoalWorld;
beforeAll(async () => { world = await goalWorld(); });
afterAll(async () => { await world.drop(); });
beforeEach(async () => {
  await world.pool.query("DELETE FROM goal_operations; DELETE FROM goals");
  Object.assign(world.ledger, { now: NOW, onGoal: undefined, reads: { goal: 0, given: 0 } });
});
const ada = () => world.users.ada!.id;
const prepare = (payee: string) => world.service.create(ada(), world.groupId, randomUUID(), world.input({ payee: { type: "ADDRESS", address: payee } }));
const refused = (field: string) => expect.objectContaining({ code: "REQUEST_INVALID", detail: { field } });

describe("a payee that would keep the money", () => {
  it("coins sent straight to a vault are never counted and stay forever, so no vault, mandate or authority of any group is a payee", async () => {
    const hex = (c: string) => c.repeat(64);
    await world.pool.query("UPDATE groups SET vault = $1, mandate = $2, authority = $3 WHERE id = $4", [address("v1"), address("m1"), address("a1"), world.groupId]);
    // Another group's, which the person asking is not in.
    const other = randomUUID();
    await world.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1, $2, 'Other', $3)", [other, hex("2"), ada()]);
    await world.pool.query("INSERT INTO group_contracts (group_id, founders, asset, mandate, authority, vault) VALUES ($1, $2, $3, $4, $5, $6)",
      [other, [], GOAL_COINS[0].contract, address("m2"), address("a2"), address("v2")]);
    for (const name of ["v1", "m1", "a1", "v2", "m2", "a2", "private-pool"]) await expect(prepare(address(name)), name).rejects.toEqual(refused("BadPayee"));
    for (const coin of GOAL_COINS) await expect(prepare(coin.contract)).rejects.toThrow();
    await expect(prepare(world.contract)).rejects.toThrow();
  });

  it("warns, without refusing, about one that only cannot receive or is not there", async () => {
    world.ledger.cannotReceive.add(address("closed", true));
    world.ledger.missing.add(address("nothing"));
    expect((await prepare(address("closed", true))).warnings).toEqual(["CANNOT_RECEIVE"]);
    expect((await prepare(address("nothing"))).warnings).toEqual(["NO_SUCH_ADDRESS"]);
    expect((await prepare(address("shop"))).warnings).toEqual([]);
  });
});

describe("copying the ledger", () => {
  it("reads the givers once on the move to paid, so the last one is not lost, and then stops", async () => {
    const goal = await world.made();
    world.gives(goal.goalId, "bo", 400_000n);
    await world.service.detail(ada(), goal.goalId);
    // Cy completes it and someone else pays before the app looks again.
    world.gives(goal.goalId, "cy", 600_000n);
    world.ledger.goals.get(goal.goalId)!.state = "PAID";
    const paid = await world.service.detail(ada(), goal.goalId);
    expect(paid.state).toBe("PAID");
    expect(paid.givers.map((g) => [g.personId, g.atoms])).toEqual(expect.arrayContaining([[world.users.bo!.id, "400000"], [world.users.cy!.id, "600000"]]));
    const reads = world.ledger.reads.goal + world.ledger.reads.given;
    await world.service.detail(ada(), goal.goalId);
    await world.service.list(ada(), world.groupId);
    expect(world.ledger.reads.goal + world.ledger.reads.given).toBe(reads);
  });

  it("reads again when money moved between two reads, and keeps the previous row if the list never adds up", async () => {
    const goal = await world.made();
    world.gives(goal.goalId, "bo", 400_000n);
    await world.service.detail(ada(), goal.goalId);
    const chainGoal = world.ledger.goals.get(goal.goalId)!;
    // Once: the total is read before a gift is visible in the records.
    let calls = 0;
    world.ledger.onGoal = () => { chainGoal.raised = ++calls === 1 ? 500_000n : 400_000n; };
    expect((await world.service.detail(ada(), goal.goalId)).raisedAtoms).toBe("400000");
    expect(calls).toBe(2);
    // Every time: nothing is stored.
    calls = 0;
    world.ledger.onGoal = () => { calls += 1; chainGoal.raised = 999_999n; };
    const kept = await world.service.detail(ada(), goal.goalId);
    expect([kept.raisedAtoms, kept.givers.map((g) => g.atoms), calls]).toEqual(["400000", ["400000"], 3]);
  });

  it("reads no finished goal again, no goal twice in a few seconds, and few things at once", async () => {
    const open = await world.made();
    const cancelled = await world.made({ title: "Two" });
    const missed = await world.made({ title: "Three" });
    world.ledger.goals.get(cancelled.goalId)!.state = "CANCELLED";
    await world.service.list(ada(), world.groupId);
    expect(world.ledger.most).toBeLessThanOrEqual(8);
    world.ledger.reads = { goal: 0, given: 0 };
    await world.service.list(ada(), world.groupId);
    expect(world.ledger.reads).toEqual({ goal: 0, given: 0 });

    // Long after: the open one is read, the closed and empty ones are not.
    world.ledger.goals.get(missed.goalId)!.state = "OPEN";
    await world.pool.query("UPDATE goals SET synced_at = to_timestamp($1)", [NOW + 2000]);
    await world.pool.query("UPDATE goals SET synced_at = now() - interval '1 minute' WHERE id = $1", [open.goalId]);
    await world.service.list(ada(), world.groupId);
    expect(world.ledger.reads.goal).toBe(1);
  });

  it("shows a member's own confirmed action straight away", async () => {
    const goal = await world.made();
    await world.service.list(ada(), world.groupId);
    const operation = randomUUID();
    await world.service.record(world.users.bo!.id, operation, await world.service.give(world.users.bo!.id, goal.goalId, "5"));
    world.gives(goal.goalId, "bo", 5n);
    await world.pool.query("INSERT INTO executions (id, action_key, group_id, kind, state, expected) VALUES ($1, $2, $3, 'GOAL_GIVE', 'CONFIRMED', '{}')",
      [randomUUID(), `sponsor:${world.users.bo!.id}:${operation}`, world.groupId]);
    const { goals: [seen] } = await world.service.list(world.users.bo!.id, world.groupId);
    expect(seen!.raisedAtoms).toBe("5");
    await world.pool.query("DELETE FROM executions");
  });
});

describe("who may take back", () => {
  it("someone who left still sees the goal their money is in and may sign, whatever the copy says", async () => {
    const goal = await world.made();
    world.gives(goal.goalId, "bo", 7n);
    const bo = world.users.bo!.id;
    await world.pool.query("UPDATE memberships SET status = 'LEFT' WHERE user_id = $1", [bo]);
    // The copy has not seen the gift.
    expect(await world.service.mayTakeBack(bo, world.groupId)).toBe(true);
    expect((await world.service.takeBack(bo, goal.goalId, "7")).fn).toBe("take_back");
    await expect(world.service.give(bo, goal.goalId, "1")).rejects.toEqual(expect.objectContaining({ code: "RESOURCE_NOT_FOUND" }));
    await expect(world.service.detail(world.users.cy!.id, "f".repeat(64))).rejects.toEqual(expect.objectContaining({ code: "RESOURCE_NOT_FOUND" }));
    await world.pool.query("UPDATE memberships SET status = 'ACTIVE' WHERE user_id = $1", [bo]);
  });
});

describe("what the screens are told", () => {
  it("says who got their money back, and who it cannot reach", async () => {
    const goal = await world.made();
    world.gives(goal.goalId, "bo", 10n);
    world.gives(goal.goalId, "cy", 20n);
    await world.service.detail(ada(), goal.goalId);
    world.ledger.now = NOW + 2000;
    world.ledger.cannotReceive.add(world.users.cy!.account);
    world.gives(goal.goalId, "bo", 0n);
    const seen = await world.service.detail(ada(), goal.goalId);
    expect(seen.returned).toEqual([{ address: world.users.bo!.account, personId: world.users.bo!.id, atoms: "10" }]);
    expect(seen.blocked).toEqual({ payee: false, members: [world.users.cy!.account] });
    world.ledger.cannotReceive.clear();
  });

  it("makes no goal from a vault that cannot pay one, and still makes one from wallets", async () => {
    const vault = world.ledger.vault;
    world.ledger.vault = null;
    await expect(world.made({ fromVault: true })).rejects.toMatchObject({ code: "REQUEST_INVALID", detail: { field: "NoVault" } });
    await expect(world.made()).resolves.toMatchObject({ goalId: expect.any(String) });
    world.ledger.vault = vault;
  });

  it("says a full goal's payee cannot be paid, and keeps who said not me", async () => {
    const goal = await world.made({ fromVault: true });
    world.ledger.cannotReceive.add(address("shop"));
    world.gives(goal.goalId, "bo", 1_000_000n);
    const full = await world.service.detail(ada(), goal.goalId);
    expect([full.fromVault, full.blocked.payee]).toEqual([true, true]);
    await world.service.decline(world.users.cy!.id, goal.goalId);
    expect((await world.service.decline(world.users.cy!.id, goal.goalId)).declinedIds).toEqual([world.users.cy!.id]);
    world.ledger.cannotReceive.clear();
  });
});
