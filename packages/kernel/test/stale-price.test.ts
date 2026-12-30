import { describe, expect, it } from "vitest";
import * as k from "../src/index.ts";
import * as f from "./fixtures.ts";

const mandate = f.mandate({ debt: { asset: f.DEBT_ASSET, maxDebt: 80n, minHealthBps: 15_000 } });
const position = { pool: f.POOL, value: 200n };

/** Every move that adds risk or lowers health, with the state in which a usable price allows it. */
const risky: [string, k.MovePlan, k.VaultState][] = [
  ["supply", f.supply(), f.vaultState()],
  ["collateral supply", f.supply({ action: "SUPPLY_COLLATERAL" }), f.vaultState()],
  ["borrow", f.supply({ action: "BORROW", asset: f.DEBT_ASSET }), f.vaultState({ healthBps: 20_000 })],
  ["collateral withdrawal with debt", f.supply({ action: "WITHDRAW_COLLATERAL" }),
    f.vaultState({ debt: 20n, healthBps: 20_000, positions: [position] })],
];

const oracle = (over: Partial<k.DecisionSnapshot["oracle"]>) =>
  f.snapshot({ oracle: { code: "OK", maxAge: 120n, maxDevBps: 200, oldestFeedTime: 950n, ...over } });

const unusable: [string, k.DecisionSnapshot, k.Now, k.DenyReason][] = [
  ["an old price the snapshot already marks", oracle({ code: "STALE_ORACLE", oldestFeedTime: null }), f.NOW, "STALE_ORACLE"],
  ["a price that aged past the limit", oracle({}), { time: 1_071n, ledger: 500 }, "STALE_ORACLE"],
  ["a zero price", oracle({ code: "INVALID_PRICE", oldestFeedTime: null }), f.NOW, "INVALID_PRICE"],
];

const decide = (plan: k.MovePlan, state: k.VaultState, snapshot = f.snapshot(), now = f.NOW) =>
  k.evaluate(plan, mandate, state, [f.rootLease()], snapshot, now);

describe.each(risky)("unusable price: %s", (_move, plan, state) => {
  it("is allowed with a usable price", () => {
    expect(decide(plan, state).verdict).toBe("ALLOW");
  });

  it.each(unusable)("is denied on %s", (_name, snapshot, now, reason) => {
    expect(f.reasons(decide(plan, state, snapshot, now))).toEqual([reason]);
  });
});

describe("unusable price leaves the way out open", () => {
  const exits: [string, k.MovePlan, k.VaultState][] = [
    ["withdrawal", f.supply({ action: "WITHDRAW" }), f.vaultState({ positions: [position] })],
    ["repayment", f.supply({ action: "REPAY", asset: f.DEBT_ASSET, amount: 20n }), f.vaultState({ debt: 20n })],
    ["collateral withdrawal without debt", f.supply({ action: "WITHDRAW_COLLATERAL" }), f.vaultState({ positions: [position] })],
  ];
  it.each(exits.flatMap(([move, plan, state]) => unusable.map(([name, snapshot, now]) => ({ move, name, plan, state, snapshot, now }))))(
    "allows a $move on $name", ({ plan, state, snapshot, now }) => {
      expect(decide(plan, state, snapshot, now).verdict).toBe("ALLOW");
    });
});
