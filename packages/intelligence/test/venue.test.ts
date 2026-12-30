// LOCAL_UNIT: fixture venue pins; no venue is deployed.
import * as k from "@sync-stellar/kernel";
import { describe, expect, it } from "vitest";
import * as m from "../src/index.ts";
import * as f from "./fixtures.ts";

const VENUE = f.addr("P");
const read = (venues: readonly m.VenuePin[]) =>
  m.decisionSnapshot(m.buildSnapshot(f.input(), { maxLedgerSpread: 5 }), [f.guard()], 600n, f.NOW, venues);

describe("venue kind", () => {
  it("marks a venue only when address and hash both match the pin", () => {
    expect(read([{ address: VENUE, wasmHash: f.hex("2") }]).pools).toContainEqual({ pool: VENUE, wasmHash: f.hex("2"), kind: "VENUE" });
    // Same code at another address is not the pinned venue.
    const elsewhere = read([{ address: f.addr("Z"), wasmHash: f.hex("2") }]).pools;
    expect(elsewhere).toContainEqual({ pool: VENUE, wasmHash: f.hex("2") });
    expect(elsewhere.filter((p) => p.kind === "VENUE")).toEqual([]);
  });

  it("leaves out a pinned venue running other code, so that SUPPLY to it is refused", () => {
    const snapshot = read([{ address: VENUE, wasmHash: f.hex("9") }]);
    expect(snapshot.pools.filter((p) => p.pool === VENUE)).toEqual([]);

    const agent = `G${"A".repeat(55)}`;
    const plan: k.MovePlan = {
      schemaVersion: 1, action: "SUPPLY", networkId: f.hex("1"), vault: f.addr("V"), mandateHash: f.hex("3"), epoch: 1,
      snapshotHash: snapshot.hash, deadline: 1_500n, agent, leaseId: 1n, pool: VENUE, asset: f.addr("U"), amount: 60n,
      minEffect: 59n, nonce: f.hex("7"),
    };
    // Even a mandate that approved the code now running gets nothing through.
    const mandate: k.ActiveMandate = {
      hash: f.hex("3"), epoch: 1, paused: false, agentRevoked: false,
      params: {
        version: 1, groupId: f.hex("4"), networkId: f.hex("1"), vault: f.addr("V"), authority: f.addr("H"), asset: f.addr("U"),
        members: [], pools: [{ pool: VENUE, wasmHash: f.hex("2"), maxExposureBps: 8_000 }], debt: null, minLiquidBps: 0,
        maxAction: 100n, maxPeriodSpend: 100n, periodSecs: 86_400n, agentBudget: 100n, agent, agentExpiresAt: 5_000n,
        oracleMaxAge: 120n, oracleMaxDevBps: 200, approvalDeadline: 500n, expiresAt: 9_000n, termsHash: f.hex("5"),
      },
    };
    const state: k.VaultState = {
      networkId: f.hex("1"), vault: f.addr("V"), idle: 1_000n, positions: [], debt: 0n, healthBps: null,
      pendingExitClaims: 0n, periodSpent: 0n, usedNonces: [], outstanding: [],
    };
    const lease: k.Lease = {
      id: 1n, parent: null, depth: 0, holder: agent, mandateHash: f.hex("3"), epoch: 1, actions: 255, pools: [VENUE],
      maxAction: 100n, budget: 100n, reserved: 0n, spent: 0n, expiresAt: 4_000n, revoked: false,
    };
    expect(k.evaluate(plan, mandate, state, [lease], snapshot, { time: f.NOW, ledger: 500 }))
      .toEqual({ verdict: "DENY", reasons: ["POOL_WASM_MISMATCH"] });
  });

  it("refuses two pins for one address", () => {
    const pin = { address: VENUE, wasmHash: f.hex("2") };
    expect(() => read([pin, pin])).toThrow("VENUE_PINS_INVALID");
  });
});

describe("whether a contract takes new money", () => {
  const status = (over: Partial<m.Observation> = {}): m.Observation => ({
    ...f.poolObservation, id: "status:pool", kind: "STATUS", unit: "open", value: 1n, ...over,
  });
  const openOf = (...extra: m.Observation[]) => {
    const input = f.input();
    const built = m.buildSnapshot({ ...input, observations: [...input.observations, ...extra] }, { maxLedgerSpread: 5 });
    return m.decisionSnapshot(built, [f.guard()], 60n, f.NOW, []).pools.find((p) => p.pool === f.addr("P"))!.open;
  };
  it("is true only for a good reading of 1, and says nothing when it was not read", () => {
    expect(openOf()).toBeUndefined();
    expect(openOf(status())).toBe(true);
    expect(openOf(status({ value: 0n }))).toBe(false);
    expect(openOf(status({ value: null, quality: "MISSING" }))).toBe(false);
    expect(openOf(status({ quality: "STALE" }))).toBe(false);
    expect(openOf(status(), status({ source: "second", value: 0n }))).toBe(false);
  });
});

describe("maturity data of a fixed-maturity venue", () => {
  const term = { maturity: f.NOW + 86_400n, exitableValue: 1n, observedAt: f.NOW };
  const snapshot = () => m.buildSnapshot(f.input(), { maxLedgerSpread: 5 });
  const hash = read([]).pools.find((p) => p.pool === VENUE)!.wasmHash;
  const at = (venues: readonly m.VenuePin[]) =>
    m.decisionSnapshot(snapshot(), [f.guard()], 600n, f.NOW, venues, new Map([[VENUE, term]]))
      .pools.find((p) => p.pool === VENUE);
  it("is attached only to the pinned venue", () => {
    expect(at([{ address: VENUE, wasmHash: hash }])).toMatchObject({ kind: "VENUE", term });
    expect(at([])).not.toHaveProperty("term");
    expect(at([{ address: VENUE, wasmHash: f.hex("e") }])).toBeUndefined();
  });
});
