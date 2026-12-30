import { describe, expect, it } from "vitest";
import { applyChainFact, applyLocalEvent, draftMandate, type ChainFact, type MandateRecord } from "../src/index.ts";
import { hex } from "./helpers.ts";

const H = hex(1);
const fact = (type: ChainFact["type"], extra: object = {}): ChainFact =>
  ({ type, txHash: hex(2), ledger: 5, closeTime: 100n, version: 2, hash: H, voters: ["a", "b"], ...extra }) as ChainFact;
const draft = (): MandateRecord => draftMandate({ version: 2, hash: H, approvalDeadline: 1000n, expiresAt: 5000n });
const awaiting = (): MandateRecord =>
  applyChainFact(applyLocalEvent(draft(), { type: "SUBMIT", version: 2, hash: H }), fact("PROPOSAL_CONFIRMED"));
const approved = (): MandateRecord =>
  applyChainFact(applyChainFact(awaiting(), fact("APPROVAL_CONFIRMED", { member: "a" })), fact("APPROVAL_CONFIRMED", { member: "b" }));
const active = (): MandateRecord => applyChainFact(approved(), fact("ACTIVATION_CONFIRMED"));

describe("mandate state machine", () => {
  it("moves DRAFT to ACTIVE and PAUSED only through confirmed facts", () => {
    expect(awaiting().state).toBe("AWAITING_APPROVAL");
    const one = applyChainFact(awaiting(), fact("APPROVAL_CONFIRMED", { member: "a" }));
    expect(one.state).toBe("AWAITING_APPROVAL");
    expect(() => applyChainFact(one, fact("ACTIVATION_CONFIRMED"))).toThrow("TRANSITION_REFUSED");
    expect(approved().state).toBe("APPROVED");
    expect(active().state).toBe("ACTIVE");
    expect(applyChainFact(active(), fact("PAUSE_CONFIRMED")).state).toBe("PAUSED");
    expect(applyChainFact(active(), fact("AGENT_REVOCATION_CONFIRMED")).agentRevoked).toBe(true);
    expect(() => applyChainFact(awaiting(), fact("APPROVAL_CONFIRMED", { member: "z" }))).toThrow("NOT_A_VOTER");
    expect(() => applyChainFact(awaiting(), fact("APPROVAL_CONFIRMED", { member: "a", txHash: "pending" }))).toThrow("CONFIRMATION_INVALID");
    expect(applyChainFact(one, fact("APPROVAL_CONFIRMED", { member: "a" }))).toBe(one);
  });

  it("refuses stale versions and other hashes", () => {
    for (const record of [awaiting(), approved(), active()]) {
      expect(() => applyChainFact(record, fact("APPROVAL_CONFIRMED", { member: "a", version: 1 }))).toThrow("STALE_VERSION");
      expect(() => applyChainFact(record, fact("ACTIVATION_CONFIRMED", { version: 1 }))).toThrow("STALE_VERSION");
      expect(() => applyChainFact(record, fact("ACTIVATION_CONFIRMED", { hash: hex(9) }))).toThrow("HASH_MISMATCH");
      expect(() => applyChainFact(record, fact("NEWER_PROPOSAL_CONFIRMED", { version: 2 }))).toThrow("STALE_VERSION");
    }
    expect(() => applyLocalEvent(draft(), { type: "SUBMIT", version: 1, hash: H })).toThrow("STALE_VERSION");
  });

  it("a newer proposal supersedes an open round; only a newer activation replaces the active mandate", () => {
    const newer = { version: 3, hash: hex(3) };
    const old = applyChainFact(approved(), fact("NEWER_PROPOSAL_CONFIRMED", newer));
    expect(old.state).toBe("SUPERSEDED");
    expect(() => applyChainFact(old, fact("ACTIVATION_CONFIRMED"))).toThrow("TRANSITION_REFUSED");
    expect(applyChainFact(active(), fact("NEWER_PROPOSAL_CONFIRMED", newer)).state).toBe("ACTIVE");
    expect(applyChainFact(active(), fact("NEWER_ACTIVATION_CONFIRMED", newer)).state).toBe("SUPERSEDED");
  });

  it("expires at the deadline and refuses late approvals and activation", () => {
    expect(applyLocalEvent(awaiting(), { type: "CLOCK", now: 999n }).state).toBe("AWAITING_APPROVAL");
    const expired = applyLocalEvent(approved(), { type: "CLOCK", now: 1000n });
    expect(expired.state).toBe("EXPIRED");
    expect(() => applyChainFact(expired, fact("ACTIVATION_CONFIRMED", { closeTime: 1000n }))).toThrow("APPROVAL_EXPIRED");
    expect(() => applyChainFact(awaiting(), fact("APPROVAL_CONFIRMED", { member: "a", closeTime: 1000n }))).toThrow("APPROVAL_EXPIRED");
    const lapsed = applyLocalEvent(active(), { type: "CLOCK", now: 5000n });
    expect(lapsed.state).toBe("EXPIRED");
    // Replaying the old activation must not bring an expired mandate back.
    expect(applyChainFact(lapsed, fact("ACTIVATION_CONFIRMED"))).toBe(lapsed);
    expect(() => applyChainFact(lapsed, fact("PAUSE_CONFIRMED"))).toThrow("TRANSITION_REFUSED");
  });

  it("accepts in-time facts that arrive after a local clock expiry", () => {
    let record = applyLocalEvent(awaiting(), { type: "CLOCK", now: 1001n });
    expect(() => applyChainFact(record, fact("ACTIVATION_CONFIRMED"))).toThrow("TRANSITION_REFUSED");
    record = applyChainFact(record, fact("APPROVAL_CONFIRMED", { member: "a" }));
    record = applyChainFact(record, fact("APPROVAL_CONFIRMED", { member: "b" }));
    expect(record.state).toBe("EXPIRED");
    expect(applyChainFact(record, fact("ACTIVATION_CONFIRMED")).state).toBe("ACTIVE");
  });

  it("local events never approve; membership change restarts the round", () => {
    expect(applyLocalEvent(draft(), { type: "MEMBERS_CHANGED" }).state).toBe("SUPERSEDED");
    expect(applyLocalEvent(awaiting(), { type: "MEMBERS_CHANGED" })).toMatchObject({ state: "AWAITING_APPROVAL", restartRequired: true });
    const rejected = applyLocalEvent(awaiting(), { type: "REJECT", version: 2, hash: H });
    expect(rejected.state).toBe("REJECTED");
    expect(() => applyChainFact(rejected, fact("APPROVAL_CONFIRMED", { member: "a" }))).toThrow("TRANSITION_REFUSED");
    expect(() => applyLocalEvent(active(), { type: "REJECT", version: 2, hash: H })).toThrow("TRANSITION_REFUSED");
  });
});
