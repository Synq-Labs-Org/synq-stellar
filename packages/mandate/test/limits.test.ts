import { describe, expect, it } from "vitest";
import { compileMandate, ORACLE_DEV_BPS_MAX } from "../src/index.ts";
import { compileInput, preferences } from "./helpers.ts";

describe("limits the mandate contract enforces", () => {
  it("accepts a price deviation up to the contract's bound and no further", () => {
    expect(ORACLE_DEV_BPS_MAX).toBe(1000);
    const widest = compileMandate(compileInput(preferences({ oracleMaxDeviationBps: ORACLE_DEV_BPS_MAX })));
    expect(widest.ok).toBe(true);
    expect(() => preferences({ oracleMaxDeviationBps: ORACLE_DEV_BPS_MAX + 1 })).toThrow("PREFERENCES_INVALID");
  });
});
