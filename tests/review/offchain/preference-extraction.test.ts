/**
 * LOCAL_UNIT. Asserts the safe behaviour, so a failure demonstrates the flaw (docs/security/OFFCHAIN_REVIEW.md).
 * One chat message of spaces must not hold the event loop.
 */
import { describe, expect, it } from "vitest";
import { ruleBasedExtractor } from "../../../packages/mandate/src/index.ts";

describe("offchain review: preference extraction", () => {
  it("reads a whitespace-only line in linear time", async () => {
    // Half the 4000 characters a message may hold; extraction reads up to 200 messages.
    const text = `${" ".repeat(1999)}x`;
    const started = performance.now();
    await ruleBasedExtractor.extract([{ id: "m1", authorId: "u1", text }]);
    expect(performance.now() - started).toBeLessThan(500);
  }, 120_000);
});
