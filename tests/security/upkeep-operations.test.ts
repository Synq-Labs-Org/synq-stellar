/**
 * LOCAL_UNIT, fixture ledger. Storage upkeep holds a paying key and runs on its own. Whatever it sends may only extend or
 * restore stored entries: never a contract call, a payment or a change of an account.
 */
import { describe, expect, it } from "vitest";
import { runUpkeep } from "../../packages/storage-lifecycle/src/index.ts";
import { config, setup, SOURCE, SOURCE_KEY } from "../../packages/storage-lifecycle/test/upkeep-world.ts";

describe("what storage upkeep can send", () => {
  it("sends only footprint extensions and restores, from its own paying account", async () => {
    // Little time left on everything, so that there is plenty to do.
    const s = setup(1);
    const result = await runUpkeep(config({ send: true }), { ...s.deps, signer: SOURCE_KEY });
    expect(result.sent.length).toBeGreaterThan(0);
    for (const tx of s.sent) {
      expect(tx.source).toBe(SOURCE);
      expect(tx.operations.map((o) => o.type).filter((t) => t !== "extendFootprintTtl" && t !== "restoreFootprint")).toEqual([]);
      expect(tx.operations.every((o) => o.source === undefined)).toBe(true);
    }
  });
});
