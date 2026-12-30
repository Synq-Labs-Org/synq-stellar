/**
 * Pressing an option: the request names the answer and the option and nothing else; the server works the values out
 * again from the ledger for whoever pressed, and hands back what the rules form is to be filled with. It writes,
 * proposes and signs nothing.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAssistant } from "../../../apps/api/src/assistant/index.ts";
import { createTools } from "../../../apps/api/src/assistant/tools/index.ts";
import { buildServer } from "../../../apps/api/src/server.ts";
import { createTurns } from "../../../packages/assistant/src/postgres/index.ts";
import { CARD_SWITCHES, type Card, type Lookups, type ShownAnswer } from "../../../packages/assistant/src/shapes/index.ts";
import { signedBytesCipher } from "../../../packages/ledger/src/index.ts";
import { ORIGIN } from "../identity-api/support.ts";
import { figures, UNIT } from "./lending.ts";
import { createWorld, type Name, type World } from "./world.ts";

const ON: Lookups = { cards: { ...CARD_SWITCHES, money_options: true }, coinMarket: false };
const cipher = signedBytesCipher(`test:${randomBytes(32).toString("base64")}`)!;
let w: World;
let cash: [bigint, bigint];
const servers: { close(): Promise<unknown> }[] = [];
let on: Awaited<ReturnType<typeof serve>>;

async function serve(lookups: Lookups) {
  const assistant = createAssistant({
    settings: { databaseUrl: w.db.url.href, readDatabaseUrl: null, claude: null, cipher, cages: 2, owner: `press-${randomUUID()}`, lookups },
    tools: createTools(w.deps()), report: () => {},
  });
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  const app = await buildServer({
    publicOrigin: ORIGIN, pool: w.pool, logger: false, ports: w.composed.ports, assistant,
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous },
  });
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  servers.push({ close: async () => { app.server.closeAllConnections(); await app.close(); await assistant.stop(); } });
  return async (who: Name | null, path: string, body: unknown = {}) => {
    const reply = await fetch(`${base}${path}`, {
      method: "POST", body: JSON.stringify(body),
      headers: { ...(who ? { cookie: w.people[who].cookie } : {}), origin: ORIGIN, "idempotency-key": randomUUID(), "content-type": "application/json" },
    });
    return { status: reply.status, body: await reply.json() as Record<string, unknown> };
  };
}

beforeAll(async () => {
  w = await createWorld({ lending: true });
  cash = [...w.both.vault.free];
  on = await serve(ON);
}, 180_000);
afterAll(async () => {
  for (const server of servers) await server.close();
  await w?.close();
});
beforeEach(() => {
  Object.assign(w.lendingPool, figures());
  w.both.vault.free = [...cash];
  w.both.vault.inPools = [0n, 0n];
  w.both.vault.pool = null;
  if (w.both.vault.active) w.both.vault.active.paused = false;
  w.fresh();
});

type Options = Extract<Card, { type: "OPTIONS" }>;
/** A finished answer of the group, or of alice alone, holding the card the look-up made. */
async function answered(place: "GROUP" | "PRIVATE_ABOUT_GROUP" = "GROUP", question = "what can we do, keep 5% in cash?", cashWords = "NONE") {
  const turn = { ...await w.turn("alice", place, w.both.id, question), lookups: ON };
  const result = await w.call(turn, "money_options", { coin: "USDC", days: "NONE", cash: cashWords });
  expect(result).toMatchObject({ ok: true });
  const card = [...turn.cards!.values()][0] as Options;
  const shown: ShownAnswer = {
    outcome: "ANSWER", ask: "NOTHING", reason: null, blocks: [], unknown: [], buttons: [], searched: [], catchUp: null, closing: null, noAi: false, cards: [card],
  };
  expect(await createTurns(w.pool, cipher).finish(turn.id, shown)).toBe("DONE");
  const at = (name: string) => `/v1/assistant/turns/${turn.id}/options/${card.ref}.${card.body.options.findIndex((o) => o.name === name)}`;
  return { turn, card, at };
}
const no = (reason: string, sentence: string) => ({ ok: false, reason, sentence });
const CHANGED = no("CHANGED", "This has changed, look again.");

describe("pressing an option", () => {
  it("returns the changes to fill the form with, worked out now for the one who pressed", async () => {
    const { at } = await answered();
    for (const who of ["alice", "bob"] as const) {
      const reply = await on(who, at("70% in cash"));
      expect(reply.status, who).toBe(200);
      expect(reply.body).toEqual({
        ok: true, groupId: w.both.id, coin: "USDC", mode: "MIXED", rulesHash: w.both.vault.active!.hash,
        name: "70% in cash", worst: "Up to all 33.00 USDC lent can be lost or stuck.", morePower: true,
        changes: [
          { rule: "minLiquidBps", coin: "USDC", bps: 7_000, from: "option" },
          { rule: "poolShareBps", coin: "USDC", pool: w.lendingPoolAddress, bps: 3_000, from: "option" },
          { rule: "maxPeriodSpend", coin: "USDC", atoms: String(11n * UNIT), from: "option" },
          { rule: "maxAction", coin: "USDC", atoms: String(11n * UNIT), from: "option" },
          { rule: "agentBudget", coin: "USDC", atoms: String(33n * UNIT), from: "option" },
          { rule: "agentDays", days: 30, from: "option" },
        ],
      });
    }
  });

  it("works for the asker's own share", async () => {
    const { at } = await answered("GROUP", "what can we do, keep 5% in cash?", "5%");
    const reply = await on("bob", at("5% in cash"));
    expect(reply.body).toMatchObject({ ok: true, changes: expect.arrayContaining([{ rule: "minLiquidBps", coin: "USDC", bps: 500, from: "option" }]) });
  });

  it("says this has changed when the money or the rules have moved, and not for interest alone", async () => {
    const first = await answered();
    w.both.vault.free = [cash[0] + UNIT, cash[1]];
    expect((await on("alice", first.at("70% in cash"))).body).toEqual(CHANGED);
    w.both.vault.free = [...cash];
    expect((await on("alice", first.at("70% in cash"))).body).toMatchObject({ ok: true });
    w.both.vault.active!.paused = true;
    expect((await on("alice", first.at("70% in cash"))).body).toEqual(CHANGED);
    w.both.vault.active!.paused = false;

    w.both.vault.inPools = [30n * UNIT, 0n];
    w.both.vault.pool = w.lendingPoolAddress;
    const lent = await answered();
    w.both.vault.inPools = [30n * UNIT + 77n, 0n];
    expect((await on("alice", lent.at("90% in cash"))).body).toMatchObject({ ok: true });
  });

  it("says this has changed when the step is no longer offered", async () => {
    const { at } = await answered();
    w.lendingPool.status = 4;
    expect((await on("alice", at("70% in cash"))).body).toEqual(CHANGED);
  });

  it("gives nothing of the group to anybody outside it, and nothing of one's private answer to another", async () => {
    const group = await answered();
    for (const who of ["mallory", "carol"] as const) {
      expect((await on(who, group.at("70% in cash"))).body, who).toEqual(no("NOT_FOUND", "I can't find that."));
    }
    expect((await on(null, group.at("70% in cash"))).status).toBe(401);
    const own = await answered("PRIVATE_ABOUT_GROUP");
    expect((await on("alice", own.at("70% in cash"))).body).toMatchObject({ ok: true });
    expect((await on("bob", own.at("70% in cash"))).body).toEqual(no("NOT_FOUND", "I can't find that."));
  });

  it("finds nothing for another card, another place in it or the option that changes nothing", async () => {
    const { turn, card, at } = await answered();
    const gone = no("NOT_FOUND", "I can't find that.");
    for (const path of [
      `/v1/assistant/turns/${randomUUID()}/options/${card.ref}.1`, `/v1/assistant/turns/${turn.id}/options/k_bcdfghjk_z.1`,
      `/v1/assistant/turns/${turn.id}/options/${card.ref}.${card.body.options.length}`, `/v1/assistant/turns/${turn.id}/options/${card.ref}.9`,
      `/v1/assistant/turns/${turn.id}/options/${card.ref}`, `/v1/assistant/turns/nonsense/options/${card.ref}.1`,
    ]) expect((await on("alice", path)).body, path).toEqual(gone);
    expect((await on("alice", at("Leave it as it is"))).body).toEqual(no("NOT_OFFERED", "This is not offered here yet."));
  });

  it("takes no value in the request", async () => {
    const { at } = await answered();
    for (const body of [{ cashBps: 0 }, { changes: [] }, { pool: w.lendingPoolAddress }]) {
      const reply = await on("alice", at("70% in cash"), body);
      expect([reply.status, (reply.body.error as { code: string }).code], JSON.stringify(body)).toEqual([400, "REQUEST_INVALID"]);
    }
  });

  it("is not there while the look-up is switched off, or while Sync is off in the group", async () => {
    const { at } = await answered();
    const off = await serve({ cards: CARD_SWITCHES, coinMarket: false });
    expect((await off("alice", at("70% in cash"))).body).toEqual(no("NOT_OFFERED", "This is not offered here yet."));
    await w.pool.query("UPDATE ai_switches SET is_on = false WHERE scope = 'GROUP' AND scope_id = $1", [w.both.id]);
    expect((await on("alice", at("70% in cash"))).body).toEqual(no("GROUP_OFF", "Sync's AI is off in this group. Everything else works."));
    await w.pool.query("UPDATE ai_switches SET is_on = true WHERE scope = 'GROUP' AND scope_id = $1", [w.both.id]);
  });

  it("writes no record, prepares no operation and keeps no draft", async () => {
    const { at } = await answered();
    const before = await w.tables();
    await on("alice", at("70% in cash"));
    const after = await w.tables();
    for (const table of Object.keys(before)) if (!["public.sessions", "public.idempotency_keys"].includes(table)) expect(after[table], table).toBe(before[table]);
  });
});
