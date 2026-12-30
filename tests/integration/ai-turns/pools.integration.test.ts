/**
 * A question about the lending pool, the whole way: the runner and its sealed worker, the real `pool_facts` tool, the
 * stored answer, the page's own reading of it, and what the card draws from it. LOCAL_UNIT: the model, the pool's
 * readings and the group's balances are stood in for.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { composeTools } from "../../../apps/api/src/assistant/tools/compose.ts";
import { createClaude } from "../../../apps/api/src/assistant/request.ts";
import { readAnswer, type CardOf } from "../../../apps/web/src/lib/assistant.ts";
import { exitOf, readPool } from "../../../apps/web/src/views/assistant/cards/PoolCard.read.ts";
import { CARD_SWITCHES, shownAnswerSchema, type Lookups } from "../../../packages/assistant/src/shapes/index.ts";
import { AQUARIUS_POOL, AQUARIUS_REVIEWED_ON } from "../../../plugins/aquarius/src/index.ts";
import { BLEND_ORACLE, BLEND_POOL, BLEND_REVIEWED_ON, CIRCLE_USDC } from "../../../plugins/blend/src/index.ts";
import { text, uses, type Behaviour } from "./claude.ts";
import { createWorld, KEY, startApi, type Api, type World } from "./support.ts";

const stood = vi.hoisted(() => ({ blend: (): unknown => null, aquarius: (): unknown => null }));
vi.mock("../../../apps/api/src/assistant/pools.ts", async (original) => ({
  ...await original<typeof import("../../../apps/api/src/assistant/pools.ts")>(),
  createPoolReaders: () => ({ blend: async () => stood.blend(), aquarius: async () => stood.aquarius() }),
}));

const ON: Lookups = { cards: { ...CARD_SWITCHES, pool_facts: true }, coinMarket: false };
const NOW_SEC = BigInt(Math.floor(Date.now() / 1000));
const units = (n: number) => BigInt(n) * 10_000_000n;

const reserve = (address: string, over: object = {}) => ({
  address, suppliedAtoms: units(1000), freeAtoms: units(900), utilisation7: 1_000_000n, supplyAprWad: 29_000_000_000_000n, ...over,
});
const blend = (over: object = {}) => ({
  address: BLEND_POOL.address, reviewedOn: BLEND_REVIEWED_ON, codeHash: BLEND_POOL.wasmHash, codeChanged: false, status: 0,
  stateWord: "active", admin: BLEND_POOL.admin, oracle: BLEND_ORACLE.address, oracleKind: "mock",
  backstop: { blnd: 1n, usdc: 1n, meetsMinimum: true, q4wPct: 500_000n }, reserves: [reserve(CIRCLE_USDC)], ledgerTime: NOW_SEC - 5n, ...over,
});
const aquarius = (over: object = {}) => ({
  address: AQUARIUS_POOL, reviewedOn: AQUARIUS_REVIEWED_ON, codeChanged: false, codePending: false, reserve0: units(1000), reserve1: units(8000),
  feeBps: 30, admin: `C${"A".repeat(55)}`, killed: false, emergencyMode: false, closeTime: NOW_SEC - 5n, offMarketBps: null, ...over,
});


stood.blend = () => blend();
stood.aquarius = () => aquarius();

let world: World;
let api: Api | undefined;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });
afterEach(async () => { await api?.close(); api = undefined; world.claude.script([]); await world.db.pool.query("DELETE FROM ai_calls"); });

const says = (): Behaviour => text(JSON.stringify({ outcome: "ANSWER", ask: "NOTHING", blocks: [], unknown: [], buttons: [] }));

describe("a question about the lending pool", () => {
  it("reaches the person as a card whose figures the page reads, and the model is told none of them", async () => {
    const positions = [{ pool: BLEND_POOL.address, asset: "USDC" }];
    const assets = [{ asset: "USDC", heldAtoms: String(units(50)), cashAtoms: "0", reservedExitAtoms: "0", inPoolsAtoms: String(units(50)) }];
    // Only the readings of the pools are stood in for (`vi.mock` above); the tools are the server's own.
    const tools = composeTools(world.db.pool, {
      ports: { assetGroups: { service: { balances: async () => ({ mode: "USDC_ONLY", assets, positions }) } }, swaps: { availability: async () => ({ status: "DISABLED" }) } } as never,
    }, {} as never);
    api = await startApi(world, { tools, settings: world.settings({ lookups: ON, claude: createClaude(KEY, world.claude.transport, ON) }) });
    world.claude.script([uses(["pool_facts", { pools: ["ADDRESS_1"], what: "ALL", amount: "NONE", move: "HALF" }]), says()], says());
    const { turnId, messageId } = await api.asks("A", `@sync can we get our money out of ${BLEND_POOL.address}?`);
    expect((await api.ended(turnId)).state).toBe("DONE");

    const read = await api.call("A", "GET", `/v1/groups/${world.group}/assistant/turns?messages=${messageId}`);
    const stored = shownAnswerSchema.parse((read.body.turns[0] as { answer: unknown }).answer);
    const page = readAnswer(stored);
    const [card] = (page?.blocks ?? []).flatMap((block) => (block.kind === "CARD" ? [block.card as CardOf<"POOL">] : []));
    expect(card?.type).toBe("POOL");
    expect(exitOf(card!.body)).toMatchObject({ headline: "Yes, right now", amber: false, coin: "USDC" });
    expect(card!.body.yourPart).toBe("This group has 50 USDC in this pool.");
    const figures = readPool(card!.body);
    expect(figures.reserves).toEqual([expect.objectContaining({ coin: "USDC", supplied: units(1000), free: units(900), lentOut: "10" })]);
    expect(figures.words).toEqual([]);
    expect(figures.mock).toBe(true);
    for (const figure of ["900 USDC", "0.0029", "supplied"]) expect(JSON.stringify(world.claude.asked.at(-1)!.body.messages.at(-1))).not.toContain(figure);
  });
});

describe("a pool asked about by its address, which the model is never shown", () => {
  const other = `C${"B".repeat(55)}`;
  const tools = () => composeTools(world.db.pool, { ports: { swaps: { availability: async () => ({ status: "DISABLED" }) } } as never }, {} as never);
  const asked = async (question: string, stand: string) => {
    api = await startApi(world, { tools: tools(), settings: world.settings({ lookups: ON, claude: createClaude(KEY, world.claude.transport, ON) }) });
    world.claude.script([uses(["pool_facts", { pools: [stand], what: "ALL", amount: "NONE", move: "HALF" }]), says()], says());
    const before = world.claude.asked.length;
    const { turnId, messageId } = await api.asks("A", `@sync ${question}`);
    expect((await api.ended(turnId)).state).toBe("DONE");
    const read = await api.call("A", "GET", `/v1/groups/${world.group}/assistant/turns?messages=${messageId}`);
    const cards = (shownAnswerSchema.parse((read.body.turns[0] as { answer: unknown }).answer).cards ?? []) as CardOf<"POOL">[];
    const sent = JSON.stringify(world.claude.asked.slice(before).map((one) => one.body.messages));
    for (const address of [BLEND_POOL.address, AQUARIUS_POOL, other]) expect(sent).not.toContain(address);
    return cards.map((card) => card.body);
  };

  it("is the address that stands in the asker's own question under that number", async () => {
    expect((await asked(`is ${other} or ${AQUARIUS_POOL} the better pool?`, "ADDRESS_2")).map((body) => body.address)).toEqual([AQUARIUS_POOL]);
  });

  it("is never an address from the chat: a number the question does not have is a pool with no record", async () => {
    api = await startApi(world);
    await api.say("B", `the pool is ${BLEND_POOL.address}`);
    await api.close();
    const [body] = await asked("what is in address 1?", "ADDRESS_1");
    expect(body).toMatchObject({ circle: "UNKNOWN", address: null });
  });
});
