/** A hundred groups fit one round, one look at each group serves every kind, and a slow node delays only the watch. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makeGroup, template, world } from "./watch-world.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
let tpl: Awaited<ReturnType<typeof template>>;
beforeAll(async () => { tpl = await template(); });
afterAll(async () => { await tpl.drop(); });

describe("a hundred groups", () => {
  it("fit one round with every kind on, one read each, and the database stays free meanwhile", async () => {
    const w = await world(tpl.name);
    try {
      await w.on("HELD", "CASH_LOW", "ENDING", "AGENT_REFUSED", "PROPOSAL_WAITING", "SERVICE_STOPPED", "CANNOT_CHECK",
        "POOL_STOPPED", "BACKSTOP_SHORT", "LENT_OUT", "FREE_LOW", "POOL_CODE");
      const groups = [];
      for (let i = 0; i < 100; i++) groups.push(await makeGroup(w.pool, ["Ada"]));
      await w.poolRows();
      // Each group's read takes half a second of the pretend node.
      w.chain.delayMs = 500;
      const started = performance.now();
      const running = w.watch.round();
      await new Promise((done) => setTimeout(done, 200));
      const asked = performance.now();
      await w.pool.query("SELECT 1");
      expect(performance.now() - asked).toBeLessThan(500);
      const result = await running;
      const took = performance.now() - started;
      w.chain.delayMs = 0;
      expect(result).toMatchObject({ groups: 100, read: 100, errors: 0, chainTrouble: false });
      expect(w.chain.reads).toBe(100);
      const next = performance.now();
      await w.tick();
      console.log(`100 groups, 500 ms a read: ${Math.round(took)} ms; with an answering node: ${Math.round(performance.now() - next)} ms`);
      expect(took).toBeLessThan(45_000);
    } finally {
      await w.watch.stop();
      await w.db.drop();
    }
  });
});
