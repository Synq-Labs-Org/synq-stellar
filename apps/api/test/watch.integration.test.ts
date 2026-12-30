/** Sync tells the group when something needs them: each kind, on a real database with made-up groups and a pretend chain. */
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { watchAlertSchema, watchPlaces, watchWords, type WatchAlert } from "../../../packages/schemas/src/index.ts";
import { DAY, makeGroup, POOL, quiet, template, UNIT, USDC, world, XLM, type MadeGroup, type World } from "./watch-world.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let tpl: Awaited<ReturnType<typeof template>>;
let w: World;
beforeAll(async () => { tpl = await template(); });
afterAll(async () => { await tpl.drop(); });
beforeEach(async () => { w = await world(tpl.name); });
afterEach(async () => { await w.watch.stop(); await w.db.drop(); });

/** The watch's own cards of a group, read as a member reads them. */
const alerts = async (group: MadeGroup): Promise<WatchAlert[]> =>
  (await w.cards(group)).filter((c) => c.kind === "WATCH_ALERT").map((c) => watchAlertSchema.parse(c.payload));
const said = async (group: MadeGroup) => (await alerts(group)).map((a) => `${a.alert} ${a.phase}`);
const words = async (group: MadeGroup) => (await alerts(group)).map(watchWords);
const rounds = async (n: number, secs = 60) => { for (let i = 0; i < n; i++) await w.tick(secs); };
const state = (group: MadeGroup, over: Parameters<typeof quiet>[1] = {}) => { w.chain.states.set(group.id, quiet(w.chain.time, over)); };
const low = () => ({ free: [80n * UNIT, 0n] as const });

describe("switches", () => {
  it("say nothing while everything is off, which is how it starts", async () => {
    const group = await makeGroup(w.pool);
    state(group, low());
    await rounds(3);
    expect(await w.cards(group)).toEqual([]);
    expect(w.chain.reads).toBe(0);
  });

  it("need both the whole and the kind", async () => {
    const group = await makeGroup(w.pool);
    state(group, low());
    await w.pool.query("INSERT INTO watch_switches (scope, is_on) VALUES ('CASH_LOW', true)");
    await rounds(3);
    expect(await said(group)).toEqual([]);
  });

  it("switched on later speak only of what is true then", async () => {
    const group = await makeGroup(w.pool);
    state(group, low());
    await rounds(3);
    state(group);
    await w.on("CASH_LOW");
    await rounds(3);
    expect(await said(group)).toEqual([]);
  });

  it("switched off keep what was said and, on again, say it is over once if it is", async () => {
    await w.on("CASH_LOW");
    const group = await makeGroup(w.pool);
    state(group, low());
    await rounds(3);
    await w.off("CASH_LOW");
    state(group);
    await rounds(3);
    expect(await said(group)).toEqual(["CASH_LOW OPEN"]);
    await w.on("CASH_LOW");
    await rounds(4);
    expect(await said(group)).toEqual(["CASH_LOW OPEN", "CASH_LOW OVER"]);
  });

  it("forget a first reading when a kind goes off", async () => {
    await w.on("CASH_LOW");
    const group = await makeGroup(w.pool);
    state(group, low());
    await w.tick();
    await w.off("CASH_LOW");
    await w.tick();
    await w.on("CASH_LOW");
    await w.tick();
    expect(await said(group)).toEqual([]);
  });
});

describe("cash under the signed reserve", () => {
  beforeEach(() => w.on("CASH_LOW"));

  it("is said once after two readings, and once when it is over", async () => {
    const group = await makeGroup(w.pool);
    state(group, low());
    await w.tick();
    expect(await said(group)).toEqual([]);
    await rounds(3);
    expect(await said(group)).toEqual(["CASH_LOW OPEN"]);
    const [card] = await alerts(group);
    expect(card).toMatchObject({ coin: "USDC", cashAtoms: String(80n * UNIT), neededAtoms: String(200n * UNIT) });
    expect(watchWords(card!)).toMatch(/^Since .+ UTC the group has 80 USDC free, under the 200 USDC its signed rules keep ready \(test money\)\./);
    state(group);
    await w.tick();
    expect(await said(group)).toEqual(["CASH_LOW OPEN"]);
    await rounds(3);
    expect(await said(group)).toEqual(["CASH_LOW OPEN", "CASH_LOW OVER"]);
  });

  it("does not speak of one low reading, or of a hair under", async () => {
    const group = await makeGroup(w.pool);
    state(group, low()); await w.tick();
    state(group); await w.tick();
    state(group, low()); await w.tick();
    state(group, { free: [199n * UNIT, 0n] });
    await rounds(3);
    expect(await said(group)).toEqual([]);
  });

  it("does not count two looks a moment apart as two readings", async () => {
    const group = await makeGroup(w.pool);
    state(group, low());
    await rounds(3, 5);
    expect(await said(group)).toEqual([]);
  });

  it("counts money already promised to a withdrawal as gone", async () => {
    const group = await makeGroup(w.pool);
    state(group, { free: [300n * UNIT, 0n], earmarked: [250n * UNIT, 0n] });
    await rounds(3);
    expect((await alerts(group))[0]).toMatchObject({ cashAtoms: String(50n * UNIT) });
  });

  it("says nothing of an empty group, or of a coin the group does not keep", async () => {
    const empty = await makeGroup(w.pool);
    state(empty, { totalShares: 0n, free: [0n, 0n], held: [0n, 0n], positions: [] });
    const single = await makeGroup(w.pool);
    state(single, { held: [1000n * UNIT, 500n * UNIT] });
    const mixed = await makeGroup(w.pool, ["Cy"], "MIXED");
    state(mixed, { held: [1000n * UNIT, 500n * UNIT] });
    await rounds(3);
    expect(await said(empty)).toEqual([]);
    expect(await said(single)).toEqual([]);
    expect((await alerts(mixed)).map((a) => a.alert === "CASH_LOW" && a.coin)).toEqual(["XLM"]);
  });

  it("ends the card, saying why, when the rules that kept the reserve run out", async () => {
    const group = await makeGroup(w.pool);
    state(group, low());
    await rounds(3);
    state(group, { ...low(), active: { ...quiet(w.chain.time).active!, expiresAt: w.chain.time } });
    await rounds(3);
    expect((await words(group))[1]).toContain("This is over: the group has no rules in force, so no cash has to be kept ready.");
  });
});

describe("end dates", () => {
  beforeEach(() => w.on("ENDING"));
  const ending = (group: MadeGroup, expiresAt: number, agentExpiresAt = expiresAt, more = {}) =>
    state(group, { active: { ...quiet(w.chain.time).active!, expiresAt, agentExpiresAt, ...more } });

  it("are said at 14 days, 3 days, within a day and once passed, each once", async () => {
    const group = await makeGroup(w.pool);
    const end = w.chain.time + 30 * DAY;
    ending(group, end);
    await rounds(3);
    expect(await said(group)).toEqual([]);
    for (const jump of [17 * DAY, 11 * DAY, 1.5 * DAY, DAY]) {
      await w.tick(jump);
      await rounds(4);
    }
    const found = await alerts(group);
    expect(found.map((a) => a.alert === "ENDING" && a.stage)).toEqual(["DAYS_14", "DAYS_3", "DAY_1", "ENDED"]);
    expect(watchWords(found[0]!)).toContain("The group's rules end on");
    expect(watchWords(found[3]!)).toContain("The agent no longer lends or brings lent money back. Anyone can still leave with their share.");
    expect(watchPlaces(found[3]!)).toEqual(["RULES", "LEAVE"]);
  });

  it("jump straight to the nearest when found late, and a clock set back says nothing again", async () => {
    const group = await makeGroup(w.pool);
    ending(group, w.chain.time + 2 * DAY);
    await rounds(3);
    expect((await alerts(group)).map((a) => a.alert === "ENDING" && a.stage)).toEqual(["DAYS_3"]);
    // A day forward, then both clocks an hour and then a fortnight back.
    await w.tick(1.5 * DAY);
    await rounds(3);
    // An hour back, then to more than a week before the end, a distance that was never said.
    for (const back of [-3600, -9 * DAY]) {
      w.clock.now += back;
      w.chain.time += back;
      await rounds(3);
    }
    expect((await alerts(group)).map((a) => a.alert === "ENDING" && a.stage)).toEqual(["DAYS_3", "DAY_1"]);
  });

  it("speak of the agent's permission when it ends before the rules, and not when the agent is stopped", async () => {
    const group = await makeGroup(w.pool);
    const stopped = await makeGroup(w.pool);
    const agentEnd = w.chain.time + 2 * DAY;
    ending(group, w.chain.time + 60 * DAY, agentEnd);
    ending(stopped, w.chain.time + 60 * DAY, w.chain.time + 2 * DAY, { agentRevoked: true });
    await rounds(3);
    expect((await words(group))[0]).toContain("The agent's permission ends on");
    expect(await said(stopped)).toEqual([]);
    ending(group, w.chain.time + 60 * DAY, agentEnd, { agentRevoked: true });
    await rounds(3);
    expect((await words(group))[1]).toContain("This is over: the agent was stopped");
  });

  it("are over, with the new date, once the rules are renewed", async () => {
    const group = await makeGroup(w.pool);
    ending(group, w.chain.time + 2 * DAY);
    await rounds(3);
    ending(group, w.chain.time + 90 * DAY);
    await w.tick();
    expect(await said(group)).toEqual(["ENDING OPEN"]);
    await rounds(3);
    expect(await said(group)).toEqual(["ENDING OPEN", "ENDING OVER"]);
    expect((await words(group))[1]).toMatch(/^This is over: new rules replaced .+ The rules now in force end on .+ UTC\.$/);
  });
});

describe("the agent refused", () => {
  beforeEach(() => w.on("AGENT_REFUSED"));
  // The refusals are stamped by the database's own clock.
  const now = () => { w.clock.now = Math.floor(Date.now() / 1000) - 120; };

  it("is said once for three in an hour, the same refusal repeated a hundred times included", async () => {
    now();
    const group = await makeGroup(w.pool);
    const id = "cd".repeat(32);
    for (let i = 0; i < 100; i++) await w.deny(group, id);
    expect((await w.pool.query("SELECT count(*)::int AS n FROM plans")).rows[0]).toEqual({ n: 1 });
    await rounds(4);
    expect(await said(group)).toEqual(["AGENT_REFUSED OPEN"]);
    expect((await words(group))[0]).toContain("refused 100 times");
  });

  it("is not said for two, nor for a held group, a stopped agent or a move still unknown", async () => {
    now();
    const two = await makeGroup(w.pool);
    await w.deny(two); await w.deny(two);
    const held = await makeGroup(w.pool);
    for (let i = 0; i < 5; i++) await w.deny(held, undefined, ["GROUP_QUARANTINED"]);
    const stopped = await makeGroup(w.pool);
    for (let i = 0; i < 5; i++) await w.move(stopped, "REJECTED", "AGENT_OFF");
    for (let i = 0; i < 5; i++) await w.move(stopped, "FAILED", "EXPIRED_NONCE_UNUSED");
    const unknown = await makeGroup(w.pool);
    for (let i = 0; i < 5; i++) await w.move(unknown, "UNKNOWN");
    await rounds(3);
    for (const group of [two, held, stopped, unknown]) expect(await said(group)).toEqual([]);
  });

  it("does not count a move that happened and turned out wrong", async () => {
    now();
    const group = await makeGroup(w.pool);
    for (let i = 0; i < 3; i++) await w.move(group, "FAILED", "POSTCONDITION_MISMATCH");
    await rounds(3);
    expect(await said(group)).toEqual([]);
  });

  it("counts moves the network refused", async () => {
    now();
    const group = await makeGroup(w.pool);
    for (let i = 0; i < 3; i++) await w.move(group, "FAILED", "PRICE_STALE");
    await rounds(3);
    expect(await said(group)).toEqual(["AGENT_REFUSED OPEN"]);
  });

  it("is over after a quiet hour only while the agent is running", async () => {
    now();
    const group = await makeGroup(w.pool);
    for (let i = 0; i < 3; i++) await w.deny(group);
    await rounds(3);
    await w.tick(3700);
    await rounds(3);
    expect(await said(group)).toEqual(["AGENT_REFUSED OPEN"]);
    for (let i = 0; i < 3; i++) { await w.worker("groupAgent", -60); await w.tick(); }
    expect(await said(group)).toEqual(["AGENT_REFUSED OPEN", "AGENT_REFUSED OVER"]);
  });
});

describe("rules waiting for signatures", () => {
  beforeEach(() => w.on("PROPOSAL_WAITING"));
  const proposed = (group: MadeGroup, hash: string, deadline: number, activeHash = "aa".repeat(32)) =>
    state(group, { proposal: { hash, deadline }, active: { ...quiet(w.chain.time).active!, hash: activeHash } });

  it("are said when the time to sign ends within a day, and only once a day whatever is proposed", async () => {
    const group = await makeGroup(w.pool);
    proposed(group, "bb".repeat(32), w.chain.time + 3 * DAY);
    await rounds(3);
    expect(await said(group)).toEqual([]);
    proposed(group, "bb".repeat(32), w.chain.time + DAY / 2);
    await rounds(3);
    expect(await said(group)).toEqual(["PROPOSAL_WAITING OPEN"]);
    expect((await words(group))[0]).toContain("less than a day away. Until they start, the present rules stay.");
    proposed(group, "cc".repeat(32), w.chain.time + DAY / 2);
    await rounds(4);
    expect(await said(group)).toEqual(["PROPOSAL_WAITING OPEN", "PROPOSAL_WAITING OVER"]);
    expect((await words(group))[1]).toBe("This is over: that proposal is no longer open.");
  });

  it("are over when they start, and when nobody signs in time", async () => {
    const started = await makeGroup(w.pool);
    const lapsed = await makeGroup(w.pool);
    const deadline = w.chain.time + 3600;
    proposed(started, "bb".repeat(32), deadline);
    proposed(lapsed, "bb".repeat(32), deadline);
    await rounds(3);
    state(started, { active: { ...quiet(w.chain.time).active!, hash: "bb".repeat(32) } });
    await w.tick(3700);
    proposed(lapsed, "bb".repeat(32), deadline);
    await rounds(3);
    expect((await words(started))[1]).toBe("This is over: the proposed rules are now in force.");
    expect((await words(lapsed))[1]).toMatch(/^This is over: the time to sign the proposed rules ran out on .+ Nothing changed\.$/);
  });
});

describe("a held agent", () => {
  beforeEach(() => w.on("HELD"));
  const lines = async (group: MadeGroup) => (await w.cards(group)).filter((c) => c.kind === "RISK_ALERT").map((c) => (c.payload as { text: string }).text);
  const seen = { observed: { vaultEffect: String(20n * UNIT), nonceConsumed: false } };

  it("is told at once where nobody told the group, in the agent's own words", async () => {
    const group = await makeGroup(w.pool);
    await w.move(group, "CONFIRMED", "POSTCONDITION_MISMATCH", seen);
    await w.tick();
    expect(await lines(group)).toEqual([
      "A move of the lending agent did not turn out as expected. Expected: at least 50 USDC. Seen: 20 USDC, and the permission for the move was not marked as used. "
      + "The agent will lend nothing more for this group. Everyone can still leave with their share.",
    ]);
    await rounds(3);
    expect(await lines(group)).toHaveLength(1);
    // The words are a copy of the agent's own.
    const agent = readFileSync("packages/asset-agent/src/agent.ts", "utf8");
    const watch = readFileSync("apps/api/src/watch/store.ts", "utf8");
    for (const piece of [
      "A move of the lending agent did not turn out as expected. Expected: ${expected}. Seen: ${seen}. ",
      "The agent will lend nothing more for this group. Everyone can still leave with their share.",
      '"an amount that was not recorded"', '"the network recorded the move as failed"', '"no amount could be read back"',
      '", and the permission for the move was not marked as used"',
    ]) {
      expect(agent).toContain(piece);
      expect(watch).toContain(piece);
    }
  });

  it("is never told twice where the agent already did", async () => {
    const group = await makeGroup(w.pool);
    const move = await w.move(group, "CONFIRMED", "POSTCONDITION_MISMATCH", seen);
    await w.pool.query("SELECT append_system_event($1, 'RISK_ALERT', '{\"text\":\"told\"}', $2)", [group.id, `agent-held:${move}`]);
    await rounds(3);
    expect(await lines(group)).toEqual(["told"]);
  });

  it("says nothing of a move an operator looked at, and tells of a later one", async () => {
    const group = await makeGroup(w.pool);
    const first = await w.move(group, "CONFIRMED", "POSTCONDITION_MISMATCH", seen);
    await w.pool.query("INSERT INTO agent_hold_reviews (execution_id, group_id, operator, reason, evidence) VALUES ($1,$2,'op','looked','{}')", [first, group.id]);
    await rounds(2);
    expect(await lines(group)).toEqual([]);
    await w.move(group, "CONFIRMED", "POSTCONDITION_MISMATCH", seen);
    await rounds(2);
    expect(await lines(group)).toHaveLength(1);
  });
});

describe("the lending pool", () => {
  beforeEach(() => w.on("POOL_STOPPED", "BACKSTOP_SHORT", "LENT_OUT", "FREE_LOW", "POOL_CODE"));
  const frozen = () => { w.chain.poolNow = { codeHash: "ab".repeat(32), status: 5, enabled: { [USDC]: true, [XLM]: true } }; return { status: 5 }; };
  /** A round with the recorder having just written, as it does every minute. */
  const recorded = async (n: number, row: Record<string, unknown> = {}) => {
    for (let i = 0; i < n; i++) {
      w.clock.now += 60; w.chain.time += 60; w.chain.ledger += 12;
      await w.poolRows(row);
      await w.watch.round();
    }
  };

  it("frozen with the coin still switched on is said at once after both the rows and our own reading", async () => {
    const group = await makeGroup(w.pool);
    await recorded(3, frozen());
    expect(await said(group)).toEqual(["POOL_STOPPED OPEN"]);
    const [card] = await alerts(group);
    expect(watchWords(card!)).toMatch(/^Since .+ UTC the lending pool is frozen: it takes no new USDC\. Your group has 700 USDC there \(test money\)\. Any member can pause the group; lifting a pause needs everybody\. Leave shows what can be taken out now\.$/);
    expect(watchPlaces(card!)).toEqual(["MONEY", "PAUSE", "LEAVE"]);
  });

  it("says nothing when our own reading disagrees or cannot be had", async () => {
    const group = await makeGroup(w.pool);
    await recorded(3, { status: 5 });
    w.chain.poolNow = "FAILS";
    await recorded(3, { status: 5 });
    expect(await said(group)).toEqual([]);
  });

  it("is over only when rows and our own reading both say it takes money again", async () => {
    const group = await makeGroup(w.pool);
    await recorded(2, frozen());
    await recorded(2);
    expect(await said(group)).toEqual(["POOL_STOPPED OPEN"]);
    w.chain.poolNow = { codeHash: "ab".repeat(32), status: 1, enabled: { [USDC]: true } };
    await recorded(3);
    expect(await said(group)).toEqual(["POOL_STOPPED OPEN", "POOL_STOPPED OVER"]);
  });

  it("names a coin the pool switched off", async () => {
    const group = await makeGroup(w.pool);
    w.chain.poolNow = { codeHash: "ab".repeat(32), status: 1, enabled: { [USDC]: false } };
    await recorded(3, { enabled: false });
    expect((await words(group))[0]).toContain("the lending pool has switched USDC off: it takes no new USDC.");
  });

  it("running unreviewed code is said, with no figure from it", async () => {
    const group = await makeGroup(w.pool);
    state(group, { positions: [{ pool: POOL, asset: 0, part: null }] });
    w.chain.poolNow = { codeHash: "ee".repeat(32), status: null, enabled: {} };
    await recorded(3, { code_hash: "ee".repeat(32), status: null, enabled: null, util_bps: null, free_atoms: null, backstop_ok: null });
    expect(await said(group)).toEqual(["POOL_CODE OPEN"]);
    const text = (await words(group))[0]!;
    expect(text).toContain("running code that Sync has not reviewed");
    expect(text).not.toMatch(/\d+ USDC/);
  });

  it("with a short backstop is said once, and over once", async () => {
    const group = await makeGroup(w.pool);
    await recorded(3, { backstop_ok: false });
    await recorded(3);
    expect(await said(group)).toEqual(["BACKSTOP_SHORT OPEN", "BACKSTOP_SHORT OVER"]);
  });

  it("nearly lent out does not flap around the line", async () => {
    const group = await makeGroup(w.pool);
    for (let i = 0; i < 4; i++) { await recorded(1, { util_bps: 9400 }); await recorded(1, { util_bps: 9600 }); }
    expect(await said(group)).toEqual([]);
    await recorded(2, { util_bps: 9600 });
    for (let i = 0; i < 4; i++) { await recorded(1, { util_bps: 9100 }); await recorded(1, { util_bps: 9600 }); }
    expect(await said(group)).toEqual(["LENT_OUT OPEN"]);
    await recorded(3, { util_bps: 8000 });
    expect(await said(group)).toEqual(["LENT_OUT OPEN", "LENT_OUT OVER"]);
    expect((await words(group))[1]).toContain("80% of the pool's USDC is lent out.");
  });

  it("says nothing about taking money out to a group that has none there", async () => {
    const group = await makeGroup(w.pool);
    state(group, { positions: [] });
    await recorded(3, { util_bps: 9900 });
    expect(await said(group)).toEqual([]);
  });

  it("is shown as unchecked while the recorder writes rows it could read nothing into", async () => {
    await w.on("CANNOT_CHECK");
    await makeGroup(w.pool);
    const blank = { status: null, enabled: null, util_bps: null, free_atoms: null, backstop_ok: null };
    const coins = async (row: Record<string, unknown>) => {
      w.clock.now += 60; w.chain.time += 60; w.chain.ledger += 12;
      await w.poolRows(row, USDC);
      await w.poolRows(row, XLM);
      await w.watch.round();
    };
    for (let i = 0; i < 3; i++) await coins(blank);
    expect(await w.notices()).toEqual([expect.stringContaining("Sync cannot check the lending pool since")]);
    for (let i = 0; i < 3; i++) await coins({});
    expect(await w.notices()).toEqual([]);
  });

  it("says only the kinds that are switched on", async () => {
    for (const kind of ["POOL_STOPPED", "BACKSTOP_SHORT", "FREE_LOW", "POOL_CODE"]) await w.off(kind);
    const group = await makeGroup(w.pool);
    await recorded(3, { ...frozen(), backstop_ok: false, util_bps: 9900 });
    expect(await said(group)).toEqual(["LENT_OUT OPEN"]);
  });

  it("with less free than a tenth of the group's part is said, and over at a fifth", async () => {
    const group = await makeGroup(w.pool);
    await recorded(3, { free_atoms: String(60n * UNIT) });
    expect((await words(group))[0]).toContain("the pool has 60 USDC free to take out, less than a tenth of the 700 USDC your group has there (test money).");
    await recorded(3, { free_atoms: String(100n * UNIT) });
    expect(await said(group)).toEqual(["FREE_LOW OPEN"]);
    await recorded(3, { free_atoms: String(200n * UNIT) });
    expect(await said(group)).toEqual(["FREE_LOW OPEN", "FREE_LOW OVER"]);
  });

  it("three troubles at once are three cards", async () => {
    const group = await makeGroup(w.pool);
    await recorded(3, { ...frozen(), backstop_ok: false, util_bps: 9900 });
    expect((await said(group)).sort()).toEqual(["BACKSTOP_SHORT OPEN", "LENT_OUT OPEN", "POOL_STOPPED OPEN"]);
  });

  it("tells a group whose rules name it though nothing is there yet, and not one that has nothing to do with it", async () => {
    const named = await makeGroup(w.pool);
    state(named, { positions: [] });
    const away = await makeGroup(w.pool);
    state(away, { positions: [], active: { ...quiet(w.chain.time).active!, pools: [] } });
    await recorded(3, frozen());
    expect((await words(named))[0]).toContain("Your group has nothing there now.");
    expect(await said(away)).toEqual([]);
  });

  it("ends the card for a group that has left the pool, without saying the pool is well", async () => {
    const group = await makeGroup(w.pool);
    await recorded(3, frozen());
    state(group, { positions: [], active: { ...quiet(w.chain.time).active!, pools: [] } });
    await recorded(3, { status: 5 });
    expect((await words(group))[1]).toBe("This is over for this group: it has nothing in that pool now and its rules no longer name it.");
  });

  it("still warns a group whose own read fails, and says the amount cannot be read", async () => {
    const group = await makeGroup(w.pool);
    await recorded(1);
    w.chain.states.set(group.id, "FAILS");
    await recorded(3, frozen());
    expect((await words(group))[0]).toContain("Sync cannot read how much of the group's money is there.");
  });

  it("is not judged from old rows, and old rows never end a card", async () => {
    const group = await makeGroup(w.pool);
    await w.poolRows(frozen());
    await rounds(1, 600);
    await rounds(3);
    expect(await said(group)).toEqual([]);
    await recorded(2, frozen());
    await w.pool.query("UPDATE pool_snapshots SET status = 1, observed_at = observed_at - interval '1 hour'");
    w.chain.poolNow = { codeHash: "ab".repeat(32), status: 1, enabled: { [USDC]: true } };
    await rounds(4);
    expect(await said(group)).toEqual(["POOL_STOPPED OPEN"]);
  });
});
