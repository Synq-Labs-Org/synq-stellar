import { describe, expect, it } from "vitest";
import { callPolicy, DEFAULT_LIMITS } from "../src/compose.ts";

describe("the sponsor's ceiling for one member call", () => {
  // Testnet charged 3.5 to 4.3 million stroops for a mandate proposal, and then asked 5,090,264 and was refused.
  it("covers proposing a mandate, which stores every term of it", () => {
    expect(callPolicy("propose", DEFAULT_LIMITS).maxFeeStroops).toBeGreaterThanOrEqual(5_090_264n);
  });

  // A mandate that also names a recurring buy's venue: testnet asked 5,661,558 to activate it.
  it("covers activating a mandate with a second venue", () => {
    expect(callPolicy("activate", DEFAULT_LIMITS).maxFeeStroops).toBeGreaterThanOrEqual(5_661_558n);
  });

  it("is not raised for any other call, and leaves the daily quotas as they were", () => {
    for (const fn of ["approve", "deposit", "request_redeem", "pause"]) {
      expect(callPolicy(fn, DEFAULT_LIMITS).maxFeeStroops).toBe(5_000_000n);
    }
    const { perSession, perAccount, global } = DEFAULT_LIMITS.calls;
    expect(callPolicy("propose", DEFAULT_LIMITS)).toMatchObject({ perSession, perAccount, global });
    expect(callPolicy("pause", DEFAULT_LIMITS).pool).toBe("safety");
  });
});
