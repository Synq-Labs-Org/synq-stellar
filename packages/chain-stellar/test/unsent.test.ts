import { describe, expect, it } from "vitest";
import { isRequestKind, minTimeOf } from "../src/unsent.ts";
import type { ExecutionRecord } from "../src/states.ts";

const of = (kind: string) => ({ id: "5e7a1c0e-0000-4000-8000-000000000001", kind }) as ExecutionRecord;

describe("which actions close their unsent bytes instead of sending them later", () => {
  it.each(["SPONSORED", "ACCOUNT_DEPLOY", "CONTRACT_DEPLOY", "PAYMENT"])("%s is a member's request", (kind) => {
    expect(isRequestKind(of(kind))).toBe(true);
    expect(minTimeOf(of(kind), 1000)).toBeGreaterThanOrEqual(745);
  });

  it.each(["CONTRIBUTE", "REDEEM", "AGENT_EXECUTE", "PAUSE", "REVOKE", "payment", ""])("%s is not: a worker resumes its bytes", (kind) => {
    expect(isRequestKind(of(kind))).toBe(false);
    expect(minTimeOf(of(kind), 1000)).toBe(1000);
  });
});
