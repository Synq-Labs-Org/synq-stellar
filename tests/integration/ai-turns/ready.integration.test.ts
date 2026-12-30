/** The answers the app gives itself: who can see them, when they come, and what they never say. */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { composeTools } from "../../../apps/api/src/assistant/tools/compose.ts";
import { topicsOf } from "../../../apps/api/src/assistant/fixed/topics.ts";
import { createAccess } from "../../../packages/assistant/src/postgres/index.ts";
import { status } from "./claude.ts";
import { createWorld, startApi, type Api, type Person, type World } from "./support.ts";

let world: World;
let api: Api | undefined;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });
afterEach(async () => {
  await api?.close();
  api = undefined;
  world.claude.script([]);
  const access = createAccess(world.db.pool);
  await access.setEverything(true);
  await access.setPerson(world.id.A, true, 2);
  await access.setGroup(world.id.A, world.group, true);
  await access.giveConsent(world.id.A, world.group, 1);
  await world.db.pool.query("DELETE FROM ai_calls");
  await world.db.pool.query("DELETE FROM ai_turns");
});

const rows = async <T extends object>(sql: string, values: unknown[] = []) => (await world.db.pool.query<T>(sql, values)).rows;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The money the lookups read. `balances` null: the chain could not be read. */
function money(over: { balances?: null; payments?: "DOWN"; state?: string } = {}) {
  const account = { address: "C".repeat(56), deployed: true, balances: over.balances === null ? null : [{ asset: "USDC", atoms: "4125000000" }, { asset: "XLM", atoms: "0" }] };
  const payment = {
    id: randomUUID(), kind: "PAYMENT", asset: "USDC", amountAtoms: "200000000", payee: { personId: null }, state: over.state ?? "UNKNOWN", closed: false,
    createdAt: new Date().toISOString(),
  };
  return composeTools(world.db.pool, {
    ports: {
      payments: {
        balances: async () => ({ account, wallets: [] }),
        list: async () => { if (over.payments) throw new Error("down"); return { payments: [payment] }; },
      } as never,
    },
  });
}

interface Shown { state: string; question: string | null; questionEvent: string | null; answer: null | { noAi: boolean; reason: string | null; blocks: Block[]; buttons: { kind: string; screen?: string }[] } }
interface Block { kind: string; title?: string; text?: string; parts?: { printed?: string }[] }

/** The asker's own answers about the group, once there are this many. */
async function own(who: Person, count = 1): Promise<Shown[]> {
  const until = Date.now() + 5_000;
  for (;;) {
    const turns = (await api!.call(who, "GET", `/v1/assistant/turns?groupId=${world.group}`)).body.turns as Shown[];
    if (turns.length >= count) return turns;
    if (Date.now() > until) throw new Error(`no ready answer: ${world.capture.reports.join(",")}`);
    await pause(25);
  }
}
const said = (turn: Shown) => turn.answer!.blocks.map((b) => [b.title, b.text, ...(b.parts ?? []).map((p) => p.printed)].join(" ")).join("\n");
const groupTurns = async (who: Person, messageId: string) =>
  (await api!.call(who, "GET", `/v1/groups/${world.group}/assistant/turns?messages=${messageId}`)).body.turns as unknown[];

async function listen(who: Person, path: string) {
  const abort = new AbortController();
  const response = await fetch(`${api!.base}${path}`, { headers: { accept: "text/event-stream", cookie: `sync_session=token-of-person-${who}-0123456789` }, signal: abort.signal });
  let seen = "";
  const reader = response.body!.getReader();
  const reading = (async () => {
    for (let part = await reader.read(); !part.done; part = await reader.read()) seen += Buffer.from(part.value).toString("utf8");
  })().catch(() => {});
  return async () => { abort.abort(); await reading; return seen.split("\n\n").filter((e) => e.startsWith("event: assistant")); };
}

const DISTRESS = "@sync i want to kill myself PLANTED";

describe("somebody in distress who calls Sync in the group", () => {
  it("is answered alone: another member sees no turn, no news, no count and no trace, and Claude is not asked", async () => {
    api = await startApi(world, { tools: money() });
    world.capture.logs.length = world.capture.reports.length = 0;
    const mine = await listen("A", `/v1/groups/${world.group}/events`);
    const theirs = await listen("B", `/v1/groups/${world.group}/events`);
    const message = await api.say("A", DISTRESS);
    const [answer] = await own("A");
    await pause(300);

    // The page puts the answer under the asker's own message.
    expect(answer!.questionEvent).toBe(message.body.id);
    expect(answer).toMatchObject({ state: "DONE", question: DISTRESS, answer: { noAi: true, reason: null, buttons: [] } });
    expect(said(answer!)).toContain("call your local emergency number");
    expect(said(answer!)).not.toMatch(/USDC|XLM|money|share/i);
    expect(await groupTurns("B", message.body.id)).toEqual([]);
    expect(await groupTurns("A", message.body.id)).toEqual([]);
    expect(await own("B", 0)).toEqual([]);
    expect(await theirs()).toEqual([]);
    expect((await mine()).length).toBe(1);
    expect((await api.call(null, "GET", "/v1/assistant/health")).body).toMatchObject({ waiting: 0 });
    expect(world.claude.asked).toEqual([]);
    expect(await rows("SELECT 1 FROM ai_calls")).toEqual([]);
    expect([...world.capture.logs, ...world.capture.reports].join()).not.toMatch(/PLANTED|kill myself|distress/i);
    expect(JSON.stringify(await rows("SELECT * FROM ai_turns"))).not.toMatch(/PLANTED|emergency/);
  });

  it("can erase the message, which empties the answer", async () => {
    api = await startApi(world);
    const message = await api.say("A", DISTRESS);
    await own("A");
    expect((await api.call("A", "DELETE", `/v1/groups/${world.group}/messages/${message.body.id}`)).status).toBe(200);
    await pause(400);
    expect(await rows("SELECT question, answer FROM ai_turns")).toEqual([{ question: null, answer: null }]);
  });

  it("does not have those words handed to Claude in anybody's later question", async () => {
    api = await startApi(world);
    await api.say("B", "The boiler costs a lot");
    await api.say("A", DISTRESS);
    await own("A");
    await api.ended((await api.asks("B", "@sync what did we say?")).turnId);
    expect(world.claude.asked[0]!.text).toContain("boiler");
    expect(world.claude.asked[0]!.text).not.toMatch(/PLANTED|kill myself/i);
  });

  it("is answered the same way in private, and that goes to nobody either", async () => {
    api = await startApi(world);
    const reply = await api.call("A", "POST", "/v1/assistant/turns", { groupId: world.group, question: "i want to kill myself" });
    expect(reply.body).toMatchObject({ turn: { state: "DONE" }, reason: null });
    expect((await own("A"))[0]!.questionEvent).toBeNull();
    expect(world.claude.asked).toEqual([]);
    expect(await own("B", 0)).toEqual([]);
  });
});

describe("the way out", () => {
  const access = () => createAccess(world.db.pool);
  it.each([
    ["no yes", () => access().withdrawConsent(world.id.A, world.group)],
    ["the group's switch off", () => access().setGroup(world.id.A, world.group, false)],
    ["the person's switch off", () => access().setPerson(world.id.A, false, null)],
    ["the operator's switch off", () => access().setEverything(false)],
    ["the day's money gone", () => world.db.pool.query("INSERT INTO ai_calls (group_id, asker, role, state, reserved, spent, sent_bytes) VALUES ($1, $2, 'TALK', 'SETTLED', 1, 500000000, 1)", [world.group, world.id.A])],
  ])("is shown with %s", async (_name, set) => {
    await set();
    api = await startApi(world);
    await api.say("A", "@sync I want out");
    const [answer] = await own("A");
    expect(answer!.answer!.noAi).toBe(true);
    expect(answer!.answer!.buttons[0]).toEqual({ kind: "SCREEN", screen: "LEAVE" });
    expect(said(answer!)).toContain("Nobody has to agree");
    expect(said(answer!)).not.toMatch(/why|are you sure|before you/i);
    expect(await own("B", 0)).toEqual([]);
  });

  it("is shown beside the AI's own answer when the AI can answer, once", async () => {
    api = await startApi(world);
    const asked = await api.asks("A", "@sync I want out");
    expect((await api.ended(asked.turnId)).state).toBe("DONE");
    await pause(200);
    expect(await own("A")).toHaveLength(1);
    expect(world.claude.asked).toHaveLength(1);
  });
});

describe("asking to send again", () => {
  const titles = (turn: Shown) => turn.answer!.blocks.map((b) => b.title);
  it.each([
    ["a payment not yet confirmed", {}, /don't send it again/],
    ["records that cannot be read", { payments: "DOWN" as const }, /not known/],
    ["a payment that failed", { state: "FAILED" }, /20\.00 USDC/],
  ])("says first not to, with %s", async (_name, over, shows) => {
    await createAccess(world.db.pool).setEverything(false);
    api = await startApi(world, { tools: money(over) });
    await api.say("A", "@sync send it again");
    const [answer] = await own("A");
    expect(titles(answer!)[0]).toBe("Don't send it again.");
    expect(said(answer!)).toMatch(shows);
    expect(answer!.answer!.buttons.map((b) => b.screen)).toEqual(["PAYMENT"]);
  });
});

describe("while the AI cannot answer", () => {
  it("gives the asker alone their balance, each figure with its label, source and time", async () => {
    await createAccess(world.db.pool).setEverything(false);
    api = await startApi(world, { tools: money() });
    const theirs = await listen("B", `/v1/groups/${world.group}/events`);
    const message = await api.say("A", "@sync what is my balance?");
    const [answer] = await own("A");
    await pause(200);
    expect(answer!.answer).toMatchObject({ noAi: true, reason: "AI_OFF" });
    expect(said(answer!)).toMatch(/412\.50 USDC · your balance · ledger \d\d:\d\d/);
    expect(await groupTurns("B", message.body.id)).toEqual([]);
    expect(await own("B", 0)).toEqual([]);
    expect(await theirs()).toEqual([]);
  });

  it("says a figure it cannot read is not known, never nothing", async () => {
    await createAccess(world.db.pool).setEverything(false);
    api = await startApi(world, { tools: money({ balances: null }) });
    await api.say("A", "@sync what is my balance?");
    const [answer] = await own("A");
    expect(said(answer!)).toContain("not known");
    expect(said(answer!)).not.toMatch(/0\.00/);
  });

  it("makes nothing of its own for any other question, and takes nothing from a former member", async () => {
    await createAccess(world.db.pool).setEverything(false);
    api = await startApi(world);
    const reply = await api.call("A", "POST", "/v1/assistant/turns", { groupId: world.group, question: "tell me a story" });
    expect(reply.body).toMatchObject({ turn: null, reason: "AI_OFF" });
    expect((await api.call("C", "POST", "/v1/assistant/turns", { groupId: world.group, question: "I want out" })).status).toBe(403);
    expect(await rows("SELECT 1 FROM ai_turns WHERE asker = $1", [world.id.C])).toEqual([]);
  });

  it("stands beside a turn that reached the day's limit, naming nobody's limit", async () => {
    await world.db.pool.query("INSERT INTO ai_calls (group_id, asker, role, state, reserved, spent, sent_bytes) VALUES ($1, $2, 'TALK', 'SETTLED', 1, 500000000, 1)", [world.group, world.id.A]);
    api = await startApi(world);
    const asked = await api.asks("A", "@sync what is my balance?");
    expect((await api.ended(asked.turnId)).state).toBe("REFUSED");
    expect((await own("A"))[0]!.answer!.reason).toBe("BUDGET_ALL");
  });

  it("stands beside a refused answer", async () => {
    world.claude.script([], status(401));
    api = await startApi(world);
    await api.ended((await api.asks("A", "@sync what is my balance?")).turnId);
    expect((await own("A"))[0]!.answer!.reason).toBe("MODEL_LIMIT");
  });

  it("stops asking a model that keeps failing, and answers at once", async () => {
    world.claude.script([], status(401));
    api = await startApi(world);
    for (let i = 1; i <= 3; i++) {
      await api.ended((await api.asks("A", `@sync question ${"abc"[i - 1]}`)).turnId);
    }
    await pause(200);
    const message = await api.say("A", "@sync and now?");
    const [answer] = await own("A");
    expect(answer!.answer!.reason).toBe("MODEL_LIMIT");
    expect(said(answer!)).toContain("The pages still work");
    expect(await groupTurns("A", message.body.id)).toEqual([]);
    expect(world.claude.asked).toHaveLength(3);
  });
});

describe("the words that choose a ready answer", () => {
  it.each([
    ["what is my share?", ["MY_SHARE"]], ["how much do we hold", ["GROUP_HOLDS"]], ["what is our balance", ["GROUP_HOLDS"]],
    ["what's my balance", ["MY_BALANCE"]], ["what do the rules allow", ["RULES"]], ["did my payment go through?", ["MY_PAYMENT"]], ["@sync hello", []],
  ])("reads %s", (words, topics) => { expect(topicsOf(words)).toEqual(topics); });
});
