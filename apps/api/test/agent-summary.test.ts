import { describe, expect, it } from "vitest";
import { summaryOf } from "../src/adapters/agent.ts";

const POOL = `CAPB${"A".repeat(46)}ZMDA12`;
const run = (action: string, amount: string) => summaryOf({ outcome: { kind: "PLAN", reasons: [], move: { action, amount, pool: POOL } } } as never);

describe("the line a planner run is shown by", () => {
  it("gives amounts, not atoms, and a short contract name, not the full address", () => {
    expect(run("SUPPLY", "150000000")).toBe("Lend 15 USDC to Blend lending pool CAPBAA…ZMDA12.");
    expect(run("WITHDRAW", "99999999")).toBe("Withdraw 9.9999999 USDC from Blend lending pool CAPBAA…ZMDA12.");
    expect(run("ENTER", "1")).toBe("Put 0.0000001 USDC into venue CAPBAA…ZMDA12.");
    expect(run("BORROW", "25000000")).toContain("2.5 of the debt asset");
  });

  it("says why nothing was moved", () => {
    expect(summaryOf({ outcome: { kind: "HOLD", reasons: ["MIN_LIQUIDITY"] } } as never)).toBe("HOLD: MIN_LIQUIDITY.");
  });
});
