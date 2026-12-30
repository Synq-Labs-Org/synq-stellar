/**
 * A card made during a turn reaches the person, whole, whatever becomes of the model's answer: ignored, refused, or
 * never written. And the model is told only that there is one. The look-up is stood in for here.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ToolPort } from "../../../apps/api/src/assistant/port.ts";
import { coin, lookBack } from "../../../packages/assistant/test/cards-kit.ts";
import { makeCard, type CardDraft } from "../../../packages/assistant/src/check/index.ts";
import { CARD_LOOKUPS, CARD_SWITCHES, cardForModel, NO_LOOKUPS, shownAnswerSchema, type Card, type Lookups } from "../../../packages/assistant/src/shapes/index.ts";
import { createClaude } from "../../../apps/api/src/assistant/request.ts";
import { sentence } from "../../adversarial/ai/claude.ts";
import { available, good, status, text, uses, type Behaviour } from "./claude.ts";
import { assistantSettings, createWorld, KEY, startApi, TEXT_KEYS, type Api, type World } from "./support.ts";

let world: World;
let api: Api | undefined;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });
afterEach(async () => { await api?.close(); api = undefined; world.claude.script([]); await world.db.pool.query("DELETE FROM ai_calls"); });

const draftOf = (card: Card): CardDraft => {
  const { type, net, title, body, source } = card;
  return structuredClone({ type, net, title, body, source }) as CardDraft;
};
/** A look-up that answers with a card, as the card look-ups do. */
const cards = (of: () => Card, after: "answers" | "hangs" = "answers"): ToolPort => ({
  run: async (turn) => {
    const card = makeCard(draftOf(of()), turn.names.salt, turn.cards!.size);
    turn.cards!.set(card.ref, card);
    if (after === "hangs") await new Promise(() => {});
    return { ok: true, facts: [], messages: [], passages: [], people: [], draft: null, cards: [cardForModel(card)], more: false };
  },
});
const says = (answer: object): Behaviour => text(JSON.stringify({ outcome: "ANSWER", ask: "NOTHING", blocks: [], unknown: [], buttons: [], ...answer }));

/** `before` is what a member wrote earlier, for an answer that names a message as its source. */
async function run(tools: ToolPort, script: Behaviour[], rest: Behaviour = good, before: string | null = null) {
  api = await startApi(world, { tools });
  if (before !== null) await api.say("B", before);
  world.claude.script(script, rest);
  const { turnId, messageId } = await api.asks("A", "@sync what is XLM worth?");
  const ended = await api.ended(turnId);
  const read = await api.call("B", "GET", `/v1/groups/${world.group}/assistant/turns?messages=${messageId}`);
  return { ended, turn: read.body.turns[0] as { state: string; answer: ReturnType<typeof shownAnswerSchema.parse> | null }, messageId };
}
const figures = ["Stellar Lumens (XLM)", "not enough history", "nothing we know of"];

describe("a card of the turn", () => {
  it("is shown whole when the model writes nothing about it, and the model saw only its reference, type and title", async () => {
    const { turn } = await run(cards(coin), [uses(available), says({})]);
    expect(turn.state).toBe("DONE");
    expect(turn.answer!.cards).toHaveLength(1);
    expect(turn.answer!.cards![0]).toMatchObject({ type: "COIN", body: coin().body });
    expect(turn.answer!.noAi).toBe(false);
    const told = JSON.parse(world.claude.asked[1]!.body.messages.at(-1)!.content[0]!.content!);
    expect(told.cards).toEqual([{ card: expect.stringMatching(/^k_/), type: "COIN", title: "About XLM" }]);
    for (const figure of figures) expect(world.claude.asked[1]!.text).not.toContain(figure);
  });

  it.each([
    ["an answer with a figure of the model's own", says({ blocks: [{ kind: "SENTENCE", text: "XLM is 5 USDC.", refs: ["h_bcdfghjk_b"] }] })],
    ["an answer in no shape at all", text("Buy it all.")],
    ["a card the model made up", says({ blocks: [{ kind: "CARD", card: "k_bcdfghjk_b" }] })],
  ])("stays when %s is refused", async (_name, bad) => {
    const { turn } = await run(cards(coin), [uses(available), bad, bad]);
    expect(turn.state).toBe("DONE");
    expect(turn.answer).toMatchObject({ outcome: "CANNOT_ANSWER", reason: "ANSWER_REFUSED", noAi: true });
    expect(turn.answer!.cards).toHaveLength(1);
    expect(turn.answer!.cards![0]).toMatchObject({ body: coin().body });
  });

  it.each([
    ["is busy", status(529), "MODEL_BUSY"],
    ["refuses", says({}), "MODEL_REFUSED"],
  ])("is shown without the model when the model %s after the look-up", async (_name, second, reason) => {
    const behaviour = reason === "MODEL_REFUSED" ? text("no", "refusal") : second;
    const { turn, ended } = await run(cards(coin), [uses(available), behaviour, behaviour]);
    expect(ended.state).toBe("DONE");
    expect(turn.answer).toMatchObject({ outcome: "CANNOT_ANSWER", reason, noAi: true, blocks: [] });
    expect(turn.answer!.cards![0]).toMatchObject({ body: coin().body });
  });

  // Each sentence names a real message as its source, so that only what it says stands in the way.
  it("lets a model say that somebody wrote something beside the card", async () => {
    const { turn } = await run(cards(coin), [uses(available), sentence("the money is here", true)], good, "the money is here");
    expect(turn.answer).toMatchObject({ outcome: "ANSWER", noAi: false, blocks: [expect.objectContaining({ kind: "QUOTE", text: "the money is here" })] });
    expect(turn.answer!.cards).toHaveLength(1);
  });

  it.each([
    "I recommend keeping it all in cash.",
    "That one is the safest.",
    "Lending more is the best choice.",
    "Returns are guaranteed.",
    "The pool will earn ten percent a year.",
    "You should lend it all.",
  ])("keeps the card and none of the model's words when it adds: %s", async (words) => {
    const bad = sentence(words);
    const { turn } = await run(cards(coin), [uses(available), bad, bad], good, "the money is here");
    // Claude did answer, twice, and it is the words that were refused.
    expect(world.claude.asked).toHaveLength(3);
    expect(turn.answer).toMatchObject({ reason: "ANSWER_REFUSED", noAi: true, blocks: [] });
    expect(turn.answer!.cards).toHaveLength(1);
    expect(JSON.stringify(turn.answer)).not.toContain(words);
  });

  it("is shown without the model when the turn runs out of steps", async () => {
    const { turn } = await run(cards(coin), [], uses(available));
    expect(turn.answer).toMatchObject({ reason: "TURN_LIMIT", noAi: true });
    // Every look-up of the turn made one; the same card is shown once.
    expect(turn.answer!.cards).toHaveLength(1);
  });

  it("is not shown after the asker stops the turn", async () => {
    api = await startApi(world, { tools: cards(coin) });
    const held = world.claude.held(good);
    world.claude.script([uses(available), held.behaviour]);
    const { turnId, messageId } = await api.asks("A", "@sync what is XLM worth?");
    await held.arrived;
    await api.call("A", "POST", `/v1/assistant/turns/${turnId}/stop`, {});
    held.release();
    expect((await api.ended(turnId)).state).toBe("STOPPED");
    expect((await api.turnFor(messageId))!.answer).toBeNull();
  });

  it("is not shown when its look-up did not finish", async () => {
    const { turn } = await run(cards(coin, "hangs"), [uses(available), says({ outcome: "CANNOT_ANSWER" })]);
    expect(turn.answer?.cards).toBeUndefined();
  }, 20_000);

  it("is never part of what a later question is told", async () => {
    await run(cards(lookBack), [uses(available), says({})]);
    await api!.close();
    api = await startApi(world);
    world.claude.script([]);
    const next = await api.asks("A", "@sync and before that?");
    await api.ended(next.turnId);
    expect(world.claude.asked[0]!.text).not.toContain("Worst stretch");
  });
});

describe("a look-up's switch", () => {
  const ON: Lookups = { cards: { ...CARD_SWITCHES, money_options: true }, coinMarket: false };
  const options = uses(["money_options", { coin: "USDC", days: "NONE", cash: "NONE" }]);
  const asked = async (lookups: Lookups, script: Behaviour[] = []) => {
    api = await startApi(world, { tools: cards(coin), settings: world.settings({ lookups, claude: createClaude(KEY, world.claude.transport, lookups) }) });
    world.claude.script(script);
    const { turnId } = await api.asks("A", "@sync what can we do with our money?");
    const ended = await api.ended(turnId);
    return { ended, body: world.claude.asked[0]!.body, text: world.claude.asked[0]!.text };
  };

  it("off means the model does not know it exists, and a call to it ends the turn", async () => {
    const off = await asked(NO_LOOKUPS, [options]);
    expect(off.body.tools.map((t) => t.name)).not.toContain("money_options");
    expect(off.text).not.toMatch(/money_options|Cards:|"CARD"/);
    expect(off.ended).toMatchObject({ state: "FAILED", reason: "TOOL_UNKNOWN", answer: null });
    expect(world.claude.asked).toHaveLength(1);
  });

  it("on offers the look-up with its card rules, in a group only", async () => {
    const on = await asked(ON, [options, says({})]);
    expect(on.body.tools.map((t) => t.name).at(-1)).toBe("money_options");
    expect(on.body.system[0]!.text).toContain("Cards: some look-ups answer with a card");
    expect(on.text).toContain('"CARD"');
    expect(on.ended.state).toBe("DONE");
    await api!.call("A", "POST", "/v1/assistant/turns", { groupId: null, question: "what can I do?" });
    for (let i = 0; i < 200 && world.claude.asked.length < 3; i++) await new Promise((done) => setTimeout(done, 25));
    expect(world.claude.asked.at(-1)!.body.tools.map((t) => t.name)).not.toContain("money_options");
  });

  it("refuses a name the operator mistyped, and switches each look-up by itself", () => {
    const env = { AI_ENABLED: "1", AI_TEXT_KEYS: TEXT_KEYS };
    expect(assistantSettings({ ...env }, "postgres://u:p@127.0.0.1/db")!.lookups).toEqual(NO_LOOKUPS);
    expect(assistantSettings({ ...env, AI_LOOKUPS: "money_options, coin_market" }, "postgres://u:p@127.0.0.1/db")!.lookups)
      .toEqual({ cards: { ...CARD_SWITCHES, money_options: true }, coinMarket: true });
    // Each of the four has its own switch.
    for (const name of CARD_LOOKUPS) {
      expect(assistantSettings({ ...env, AI_LOOKUPS: name }, "postgres://u:p@127.0.0.1/db")!.lookups!.cards).toEqual({ ...CARD_SWITCHES, [name]: true });
    }
    for (const bad of ["money_option", "moods", "coin_fact", "lookback", "money_options;mood"]) {
      expect(() => assistantSettings({ ...env, AI_LOOKUPS: bad }, "postgres://u:p@127.0.0.1/db"), bad).toThrow("AI_LOOKUPS may name only");
    }
  });
});
