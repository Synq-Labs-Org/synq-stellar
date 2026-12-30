/** The test pool's rate, how full it is, its free cash and its state, for a coin group: each said to be test money. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CARD_SWITCHES, type Lookups, type ToolResult } from "../../../packages/assistant/src/shapes/index.ts";
import { figures, UNIT } from "./lending.ts";
import { createWorld, type Name, type World } from "./world.ts";

let w: World;
beforeAll(async () => { w = await createWorld({ lending: true }); }, 180_000);
afterAll(async () => { await w?.close(); });
beforeEach(() => { Object.assign(w.lendingPool, figures()); w.fresh(); });

const ON: Lookups = { cards: CARD_SWITCHES, coinMarket: true };
const OFF: Lookups = { cards: CARD_SWITCHES, coinMarket: false };
async function ask(what: string, coin = "USDC", who: Name = "alice", group = w.both.id, lookups = ON) {
  const turn = { ...await w.turn(who, "GROUP", group), lookups };
  return w.call(turn, "market_facts", { what, coin });
}
/** Each fact as printed, without where and when it was read. */
const said = (result: ToolResult) => {
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  return (result as Extract<ToolResult, { ok: true }>).facts.map((f) => f.printed.replace(/ · (ledger|Sync records)( [0-9]+ [A-Z][a-z]+)?( [0-9:]+ UTC)?(?= · |$)/, ""));
};

describe("the lending pool for a coin group", () => {
  it("says the rate, how full it is and its state, as test money", async () => {
    expect(said(await ask("LENDING_RATES"))).toEqual([
      "USDC: 4% a year, not compounded, pool CAPB…5PRW · lending rate, test money",
      "50% of the pool's USDC is lent out · how much of the pool is lent out, test money",
      "the pool takes new USDC · state of the pool, test money",
    ]);
  });

  it("says the free cash in the coin asked for, and both coins when neither is named", async () => {
    expect(said(await ask("POOL_CASH"))[0]).toMatch(/^4999\.\d+ USDC · cash free in the pool, test money$/);
    expect(said(await ask("LENDING_RATES", "ANY")).filter((s) => s.includes("a year"))).toEqual([
      expect.stringMatching(/^USDC: /), expect.stringMatching(/^XLM: /),
    ]);
  });

  it("never rounds a small rate away or calls a fuller pool emptier", async () => {
    w.lendingPool.rOne = 750;
    expect(said(await ask("LENDING_RATES"))[0]).toContain("USDC: 0.003% a year");
    w.lendingPool.dSupply = 5_000n * UNIT + 1n;
    expect(said(await ask("LENDING_RATES"))[1]).toContain("50.01% of the pool's USDC is lent out");
  });

  it.each([[2, "the pool is on ice: Sync puts nothing new in"], [4, "the pool is frozen: it takes no new USDC"], [6, "the pool is being set up: it takes no new USDC"]])(
    "names the state %i", async (status, words) => {
      w.lendingPool.status = status;
      expect(said(await ask("LENDING_RATES"))[2]).toContain(words);
    });

  it("still says the pool takes new money when nearly all of the coin is lent out", async () => {
    Object.assign(w.lendingPool, { dSupply: 9_900n * UNIT, cash: 100n * UNIT });
    expect(said(await ask("LENDING_RATES")).slice(1)).toEqual([
      "99% of the pool's USDC is lent out · how much of the pool is lent out, test money",
      "the pool takes new USDC · state of the pool, test money",
    ]);
  });

  it("says not known, never nothing, when the pool does not answer", async () => {
    w.lendingPool.status = null;
    expect(said(await ask("LENDING_RATES"))).toEqual(["not known · lending rate, test money (USDC)"]);
    expect(said(await ask("POOL_CASH"))).toEqual(["not known · cash free in the pool, test money (USDC)"]);
  });

  it("gives coin groups no price, and nothing at all while switched off", async () => {
    expect(said(await ask("PRICE"))).toEqual(["not offered · price, test money"]);
    for (const what of ["LENDING_RATES", "POOL_CASH"]) {
      expect(said(await ask(what, "USDC", "alice", w.both.id, OFF))[0]).toMatch(/^not offered · /);
    }
  });

  it("is only for the group's own members", async () => {
    expect(await ask("LENDING_RATES", "USDC", "mallory")).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(await ask("POOL_CASH", "USDC", "carol")).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });
});
