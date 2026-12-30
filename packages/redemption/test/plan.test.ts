import { describe, expect, it } from "vitest";
import { plan } from "../src/plan.ts";

/** Two requests; the first holds `earmarked`, the second is short of cash. */
const action = (earmarked: bigint) => plan({
  view: {
    now: 0n, pools: [], venues: [], valuation: { idle: earmarked, nav: 20_000n, totalShares: 20_000n },
    requests: [1n, 2n].map((id) => ({ id, member: "m", shares: 10_000n, minOut: 0n, deadline: 100n, earmarked: id === 1n ? earmarked : 0n })),
  } as never,
  consents: new Map(), held: new Map(),
}).action;

describe("releasing an earmark", () => {
  it("leaves the exit buffer the vault itself keeps, and releases only what is above it", () => {
    // Claim 10000, buffer 10: the vault would free nothing, so sending would only cost a fee.
    expect(action(10_010n)?.kind).not.toBe("release");
    expect(action(10_011n)?.kind).toBe("release");
  });
});
