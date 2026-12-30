/** LOCAL_UNIT: a fixture funding service; it shows ordering and stop conditions only. */
import { describe, expect, it, vi } from "vitest";
import { Refusal } from "@sync-stellar/domain";
import { EXPIRY_GRACE_SECONDS, fundingStep, type FundingSteps } from "../src/funding-step.ts";
import { fixtureFunding } from "./fixture-funding.ts";

const run = (f: ReturnType<typeof fixtureFunding>, now = 1000) => fundingStep(f.funding, "id", now);

describe("fundingStep", () => {
  it("drives the CCTP steps in order and reports credit only from the row", async () => {
    const f = fixtureFunding("CCTP");
    expect(await run(f)).toMatchObject({ outcome: null, state: "READY" });
    expect(await run(f)).toMatchObject({ outcome: "CREDITED" });
    expect(f.calls).toEqual(["markReady", "confirmSource", "pollAttestation", "relayMint", "finalize", "recover"]);
  });

  it("uses only its own route's steps", async () => {
    for (const [route, step] of [["NATIVE", "confirmCredit"], ["REFERENCED", "finalize"]] as const) {
      const f = fixtureFunding(route, { state: "READY" });
      await run(f);
      expect(f.calls[0]).toBe(step);
      expect(f.calls).not.toContain("relayMint");
    }
  });

  it("keeps waiting through a refusal and passes on the rate limit", async () => {
    const f = fixtureFunding("CCTP", { state: "READY" });
    f.funding.pollAttestation = vi.fn<FundingSteps["pollAttestation"]>(async () => ({ deposit: f.row(), retryAfterSeconds: 90 }));
    f.funding.relayMint = async () => { throw new Refusal("CCTP_ROUTE_DISABLED"); };
    expect(await run(f)).toMatchObject({ outcome: null, retryAfterSeconds: 90, refusal: "CCTP_ROUTE_DISABLED" });
    f.funding.relayMint = async () => { throw new Error("socket closed"); };
    await expect(run(f)).rejects.toThrow("socket closed");
  });

  it("never gives up on a possible burn, and closes an unfunded intent after the grace period", async () => {
    const late = 2000 + EXPIRY_GRACE_SECONDS;
    const burned = fixtureFunding("CCTP", { state: "SOURCE_SUBMITTED", progress: { sourceTx: "0x1" }, stuck: true });
    expect((await run(burned, late)).outcome).toBeNull();
    expect((await run(fixtureFunding("CCTP", { state: "READY", stuck: true }), late)).outcome).toBe("EXPIRED");
    expect((await run(fixtureFunding("NATIVE", { state: "CREATED" }), late)).outcome).toBe("EXPIRED");
    expect((await run(fixtureFunding("NATIVE", { state: "CREATED", flags: ["QUARANTINED"] }), 1000)).outcome).toBe("QUARANTINED");
  });

  it("keeps a quarantined CCTP deposit open while it can still be corrected", async () => {
    const quarantined = () => fixtureFunding("CCTP", { state: "SOURCE_SUBMITTED", flags: ["QUARANTINED"], progress: { sourceTx: "0x1" }, stuck: true });
    expect((await run(quarantined(), 1000)).outcome).toBeNull();
    expect((await run(quarantined(), 2000 + EXPIRY_GRACE_SECONDS)).outcome).toBe("QUARANTINED");
  });

  it("never closes as unfunded what contract state says was deposited", async () => {
    const f = fixtureFunding("NATIVE", { state: "READY", stuck: true });
    f.funding.depositedOnChain = async () => true;
    expect(await run(f, 2000 + EXPIRY_GRACE_SECONDS)).toMatchObject({ outcome: null, refusal: "CREDIT_UNPROVEN" });
  });
});
