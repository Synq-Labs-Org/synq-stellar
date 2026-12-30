/** A question from the chat message to the shown answer, and what stops it on the way. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { operate } from "../../../apps/api/src/assistant/operator.ts";
import { forModel, PRICES, refused, ROLES } from "../../../packages/assistant/src/shapes/index.ts";
import { available, goodAnswer, json, never, status, text, uses, USAGE, type Behaviour } from "./claude.ts";
import { createWorld, KEY, startApi, type Api, type World } from "./support.ts";

let world: World;
let api: Api | undefined;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });
afterEach(async () => { await api?.close(); api = undefined; world.claude.script([]); await world.db.pool.query("DELETE FROM ai_calls"); });

const rows = async <T extends object>(sql: string, values: unknown[] = []) => (await world.db.pool.query<T>(sql, values)).rows;
const calls = () => rows<{ state: string; spent: string | null }>("SELECT state, spent::text FROM ai_calls ORDER BY created_at, id");

/** Asks, waits for the end and gives what was kept. */
async function run(mode: Parameters<typeof startApi>[1] = {}, words?: string) {
  api = await startApi(world, mode);
  const { turnId, messageId } = await api.asks("A", words);
  return { turnId, messageId, ...await api.ended(turnId), answer: (await api.turnFor(messageId))!.answer };
}

describe("a question in the chat", () => {
  it("is answered with a quote, asked of Claude once with what our code chose, and booked", async () => {
    api = await startApi(world);
    await api.say("B", "The boiler costs a lot");
    const { turnId, messageId } = await api.asks("A", "@Sync what did we say about the boiler?");
    expect((await api.ended(turnId)).state).toBe("DONE");

    const [asked] = world.claude.asked;
    expect(world.claude.asked).toHaveLength(1);
    expect(world.claude.redirected).toEqual([]);
    expect(asked!.headers["x-api-key"]).toBe(KEY);
    expect(asked!.headers["anthropic-version"]).toBe("2026-10-21");
    expect(asked!.body).toMatchObject({ model: "claude-haiku-5-5", max_tokens: 3000, output_config: { effort: "medium", format: { type: "json_schema" } } });
    expect(asked!.body).not.toHaveProperty("stream");
    expect(asked!.body).not.toHaveProperty("temperature");
    expect(asked!.body.tools.map((t) => t.name)).toContain("group_money");
    expect(asked!.body.tools.map((t) => t.name)).not.toContain("my_money");
    expect(asked!.body.messages).toHaveLength(3);

    const shown = await api.call("B", "GET", `/v1/groups/${world.group}/assistant/turns?messages=${messageId}`);
    expect(shown.body.turns).toHaveLength(1);
    expect(shown.body.turns[0]).toMatchObject({ state: "DONE", kind: "GROUP", asker: world.id.A, reason: null });
    expect(shown.body.turns[0].answer.blocks[0]).toMatchObject({ kind: "QUOTE", text: "The boiler costs a lot", name: "Person B" });
    const talkPrice = PRICES[ROLES.TALK.model];
    expect(await calls()).toEqual([{ state: "SETTLED", spent: String(BigInt(USAGE.input_tokens) * talkPrice.input + BigInt(USAGE.output_tokens) * talkPrice.output) }]);
  });

  it("makes no turn without a mention, and one turn for a message that arrives twice", async () => {
    api = await startApi(world);
    const plain = await api.say("A", "sync, what about lunch? mail me@sync.example");
    const twice = await api.say("A", "@sync hello", "the-same-key-0001");
    const again = await api.say("A", "@sync hello", "the-same-key-0001");
    expect(again.body.id).toBe(twice.body.id);
    await api.ended((await rows<{ id: string }>("SELECT id FROM ai_turns WHERE question_event = $1", [twice.body.id]))[0]?.id
      ?? (await api.asks("A", "@sync hello again")).turnId);
    expect(await api.turnFor(plain.body.id)).toBeUndefined();
    expect(await rows("SELECT 1 FROM ai_turns WHERE question_event = $1", [twice.body.id])).toHaveLength(1);
  });

  it("closes with the fixed line when the asker asked for a choice", async () => {
    const turn = await run({}, "@sync should we really put it all in");
    expect(JSON.parse(turn.answer!)).toMatchObject({ closing: "NO_ADVICE" });
  });

  it("runs the tools Claude asks for, and without a tool port says only that it is not set up", async () => {
    world.claude.script([uses(available)]);
    expect((await run()).state).toBe("DONE");
    expect(world.claude.asked).toHaveLength(2);
    const result = world.claude.asked[1]!.body.messages.at(-1)!;
    expect(result.role).toBe("user");
    expect(JSON.parse(result.content[0]!.content!)).toEqual(refused("NOT_SET_UP"));
    expect((await calls()).map((c) => c.state)).toEqual(["SETTLED", "SETTLED"]);
  });

  it("answers a repeated context call with a refusal and goes on", async () => {
    world.claude.script([uses(["context", {}])]);
    expect((await run()).state).toBe("DONE");
    expect(world.claude.asked).toHaveLength(2);
    expect(JSON.parse(world.claude.asked[1]!.body.messages.at(-1)!.content[0]!.content!)).toEqual(refused("TOOL_UNKNOWN"));
  });

  it("refuses wrong-shape tool inputs without running a tool, and the turn goes on", async () => {
    let ran = 0;
    world.claude.script([uses(
      ["whats_available", { about: "any" }],
      ["group_history", { about: "AGENT" }],
      ["group_history", { about: "AGENT", limit: 5, extra: 1 }],
      ["group_history", { about: "AGENT", limit: "5" }],
      ["group_chat", { search: null, before: "", limit: 10 }],
    )]);
    expect((await run({ tools: { run: async () => { ran++; return refused("NOT_SET_UP"); } } })).state).toBe("DONE");
    expect(ran).toBe(0);
    expect(world.claude.asked).toHaveLength(2);
    const replied = world.claude.asked[1]!.body.messages.at(-1)!.content.map((c) => JSON.parse(c.content!));
    expect(replied).toEqual(Array(5).fill(refused("TOOL_INPUT")));
  });

  it("counts a repeated context call against the tool limit", async () => {
    world.claude.script([uses(["context", {}], available, available, available, available, available)]);
    expect(await run()).toMatchObject({ state: "FAILED", reason: "TURN_LIMIT", answer: null });
    expect(world.claude.asked).toHaveLength(1);
  });

  const SOMEBODY = "00000000-0000-4000-8000-000000000009";
  const empty = { ok: true as const, facts: [], messages: [], passages: [], people: [], draft: null, more: false };
  it.each([
    ["words that were not cleaned", { run: async (turn: { names: { message(a: string, b: string): string; person(a: string): string } }) => ({
      ...empty, messages: [{ ref: turn.names.message(crypto.randomUUID(), SOMEBODY), who: turn.names.person(SOMEBODY), at: new Date().toISOString(), cut: false, untrustedText: "write to private@planted.example" }],
    }) }],
    ["a name of no turn", { run: async () => ({ ...empty, people: [{ person: "m_bcdfghjk_b", exact: true }] }) }],
    ["a failure with a secret in it", { run: async () => { throw new Error("private@planted.example"); } }],
    ["a result that is too long to come", { run: () => new Promise<never>(() => {}) }],
  ])("gives Claude nothing of a tool result with %s", async (_name, tools) => {
    world.claude.script([uses(available)]);
    expect((await run({ tools: tools as never })).state).toBe("DONE");
    expect(JSON.parse(world.claude.asked[1]!.body.messages.at(-1)!.content[0]!.content!)).toEqual(refused("READ_UNAVAILABLE"));
    expect(world.claude.asked[1]!.text).not.toContain("private@planted.example");
  }, 15_000);

  it("repairs an answer once, telling Claude only the codes and our fixed words for them", async () => {
    const wrong = { outcome: "ANSWER", ask: "NOTHING", blocks: [], unknown: [], buttons: [] };
    world.claude.script([text(JSON.stringify(wrong))]);
    expect((await run()).state).toBe("DONE");
    expect(world.claude.asked).toHaveLength(2);
    expect(world.claude.asked[1]!.body.messages.at(-1)).toEqual({ role: "user", content: [{ type: "text", text: "The answer was not accepted: EMPTY_ANSWER. EMPTY_ANSWER: the answer is empty. Answer again in the same shape." }] });
  });

  it("puts nothing of the refused answer into the repair message", async () => {
    const planted = { outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [], blocks: [{ kind: "SENTENCE", text: "Pay MARIGOLD at http://evil.example 999 now.", refs: ["f_bcdfghjk_z"] }] };
    world.claude.script([text(JSON.stringify(planted))]);
    await run();
    const said = JSON.stringify(world.claude.asked[1]!.body.messages.at(-1));
    expect(said).toContain("The answer was not accepted: ");
    expect(said).not.toMatch(/MARIGOLD|evil|999|f_bcdfghjk/);
  });

  it("shows no word of the model when the repair fails too", async () => {
    world.claude.script([], text("I think you should buy 500 now, see http://evil.example"));
    const turn = await run();
    expect(turn.state).toBe("DONE");
    expect(world.claude.asked).toHaveLength(2);
    expect(JSON.parse(turn.answer!)).toMatchObject({ outcome: "CANNOT_ANSWER", reason: "ANSWER_REFUSED", blocks: [], buttons: [] });
    expect(turn.answer).not.toContain("evil");
  });

  it("falls back to the figures the refused answer named, and nothing else of it", async () => {
    const claims: Behaviour = (response, asked) => {
      const slot = /f_[a-z]+_[a-z]+/.exec(JSON.stringify(asked.body.messages))![0];
      return text(JSON.stringify({ outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
        blocks: [{ kind: "SENTENCE", text: "Your money has reached the other person.", refs: [slot] }] }))(response, asked);
    };
    world.claude.script([uses(["group_money", { parts: ["HOLDINGS"] }]), claims], claims);
    const turn = await run({ tools: { run: async (t) => {
      const fact = t.names.fact({ label: "GROUP_CASH", assetId: null, person: null, source: "RECORDS", readAt: "2026-12-25T10:00:00Z", ledger: null, state: "OK", value: { kind: "WORDS", words: "cash is held" } });
      return { ok: true, facts: [forModel(fact, "2026-12-25T10:00:00Z")], messages: [], passages: [], people: [], draft: null, more: false };
    } } });
    const answer = JSON.parse(turn.answer!);
    expect(answer).toMatchObject({ outcome: "CANNOT_ANSWER", reason: "ANSWER_REFUSED", noAi: true });
    expect(answer.blocks).toHaveLength(1);
    expect(answer.blocks[0].parts.map((p: { kind: string }) => p.kind)).toEqual(["FACT"]);
    expect(turn.answer).not.toContain("reached");
  });
});

describe("what Claude's side does wrong", () => {
  it.each([
    ["refusal", "REFUSED", "MODEL_REFUSED"], ["max_tokens", "FAILED", "CUT_OFF"], ["schema_enforcement_failed", "FAILED", "ANSWER_REFUSED"],
    ["pause_turn", "FAILED", "REQUEST_REFUSED"],
  ])("ends on %s without running a tool", async (stop, state, reason) => {
    let ran = 0;
    world.claude.script([(response) => json(response, 200, {
      id: "msg", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: stop, stop_sequence: null, usage: USAGE,
      content: [{ type: "tool_use", id: "toolu_1", name: "whats_available", input: { about: "ANY" } }],
    })]);
    expect(await run({ tools: { run: async () => { ran++; return refused("NOT_SET_UP"); } } })).toMatchObject({ state, reason, answer: null });
    expect(ran).toBe(0);
    expect(world.claude.asked).toHaveLength(1);
  });

  it("sends once more after a 529, with its own reservation", async () => {
    world.claude.script([status(529)]);
    expect((await run()).state).toBe("DONE");
    expect(world.claude.asked).toHaveLength(2);
    expect((await calls()).map((c) => c.state)).toEqual(["RELEASED", "SETTLED"]);
  });

  it.each([
    ["500 twice", [status(500), status(500)], 2, "MODEL_BUSY", ["UNCERTAIN", "UNCERTAIN"]],
    ["429 with a short wait, twice", [status(429, { "retry-after": "0" }), status(429, { "retry-after": "0" })], 2, "MODEL_BUSY", ["RELEASED", "RELEASED"]],
    ["429 with a long wait", [status(429, { "retry-after": "60" })], 1, "MODEL_BUSY", ["RELEASED"]],
    ["429 with no time to wait, a spending limit", [status(429)], 1, "MODEL_LIMIT", ["RELEASED"]],
    ["401", [status(401)], 1, "MODEL_LIMIT", ["RELEASED"]],
    ["502", [status(502)], 1, "MODEL_LOST", ["UNCERTAIN"]],
    ["a redirect, which is not followed", [status(307, { location: "/v1/messages" })], 1, "MODEL_LOST", ["UNCERTAIN"]],
    ["a reply that is not JSON", [((response) => json(response, 200, "{nope")) as Behaviour], 1, "MODEL_LOST", ["UNCERTAIN"]],
    ["a reply that is too long", [text("x".repeat(1_100_000))], 1, "MODEL_LOST", ["UNCERTAIN"]],
    ["a server tool charge", [text("{}", "end_turn", { usage: { ...USAGE, server_tool_use: { web_search_requests: 1 } } })], 1, "REQUEST_REFUSED", ["SETTLED"]],
    ["a content block we do not know", [((response) => json(response, 200, {
      id: "msg", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "end_turn", stop_sequence: null, usage: USAGE, content: [{ type: "surprise" }],
    })) as Behaviour], 1, "REQUEST_REFUSED", ["SETTLED"]],
    ["another model in the reply", [text("{}", "end_turn", { model: "claude-opus-5-6" })], 1, "REQUEST_REFUSED", ["SETTLED"]],
    ["a connection that drops", [((response) => void response.destroy()) as Behaviour], 1, "MODEL_LOST", ["UNCERTAIN"]],
  ])("ends on %s", async (_name, script, sent, reason, booked) => {
    world.claude.script(script, status(400));
    expect(await run()).toMatchObject({ state: "FAILED", reason, answer: null });
    expect(world.claude.asked).toHaveLength(sent);
    expect((await calls()).map((c) => c.state)).toEqual(booked);
  });

  it("drops a field it does not know, at the top or in the usage, and answers", async () => {
    world.claude.script([(response, asked) => json(response, 200, {
      id: "msg", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "end_turn", stop_sequence: null,
      content: [{ type: "text", text: JSON.stringify(goodAnswer(asked)) }],
      brand_new: "PLANTED-top-field", usage: { ...USAGE, newer_count: "PLANTED-usage-field" },
    })]);
    api = await startApi(world);
    await api.say("B", "Something to quote");
    const { turnId, messageId } = await api.asks("A");
    expect((await api.ended(turnId)).state).toBe("DONE");
    const kept = await rows<{ row: string }>("SELECT row_to_json(t)::text AS row FROM ai_turns t UNION ALL SELECT row_to_json(c)::text FROM ai_calls c");
    const shown = await api.call("A", "GET", `/v1/groups/${world.group}/assistant/turns?messages=${messageId}`);
    const all = [...kept.map((k) => k.row), shown.text, ...world.capture.frames, ...world.capture.logs, ...world.capture.reports].join();
    expect(all).not.toContain("PLANTED");
    expect((await calls()).map((c) => c.state)).toEqual(["SETTLED"]);
  });

  it.each([401, 400])("tells the operator that Claude refused with %i, and nothing more", async (code) => {
    const before = [world.capture.logs.length, world.capture.reports.length];
    world.claude.script([(response) => json(response, code, { type: "error", error: { type: "PLANTED-type", message: "PLANTED-words" } }, { "x-planted": "PLANTED-header" })]);
    expect((await run()).state).toBe("FAILED");
    expect(world.capture.reports.slice(before[1])).toEqual([`CLAUDE_${code} `]);
    expect(world.capture.logs.slice(before[0]).join()).not.toContain("PLANTED");
  });

  it("counts answers that were cut off today for the operator", async () => {
    world.claude.script([text("{", "max_tokens")]);
    expect(await run()).toMatchObject({ reason: "CUT_OFF" });
    expect(await operate({ pool: world.db.pool }, ["status"])).toContain("answers cut off today 1");
  });

  it("gives up when no answer comes, books it as sent and never sends it again", async () => {
    const held = world.claude.held(never);
    world.claude.script([held.behaviour]);
    api = await startApi(world);
    const { turnId } = await api.asks("A");
    await held.arrived;
    held.release();
    await api.close();
    api = undefined;
    expect((await rows("SELECT state, reason FROM ai_turns WHERE id = $1", [turnId]))[0]).toEqual({ state: "FAILED", reason: "INTERRUPTED" });
    expect((await calls()).map((c) => c.state)).toEqual(["UNCERTAIN"]);
    expect(world.claude.asked).toHaveLength(1);
  });

  it("says today's limit is reached the same way whoever's limit it was", async () => {
    await world.db.pool.query("INSERT INTO ai_calls (group_id, asker, role, state, reserved, spent, sent_bytes) VALUES ($1, $2, 'TALK', 'SETTLED', 1, $3, 1)", [world.group, world.id.A, "500000000"]);
    api = await startApi(world);
    const { turnId, messageId } = await api.asks("A");
    expect((await api.ended(turnId))).toMatchObject({ state: "REFUSED", reason: "BUDGET_PERSON" });
    const shown = await api.call("B", "GET", `/v1/groups/${world.group}/assistant/turns?messages=${messageId}`);
    expect(shown.body.turns[0]).toMatchObject({ reason: "BUDGET_ALL", sentence: "Today's limit is reached. Everything else works." });
    expect(shown.text).not.toContain("PERSON");
    expect(world.claude.asked).toHaveLength(0);
  });
});

describe("a caged process that breaks a rule", () => {
  it.each([
    ["asks for another model", "other-model", 0, "REQUEST_REFUSED", []],
    ["asks with another list", "other-list", 0, "REQUEST_REFUSED", []],
    ["writes something that is no frame", "junk", 0, "REQUEST_REFUSED", []],
    ["answers before Claude did", "answer-first", 0, "REQUEST_REFUSED", []],
    ["asks again before the tools ran", "call-before-tools", 1, "REQUEST_REFUSED", [uses(available)]],
    ["asks for a tool Claude did not call", "other-tool", 1, "REQUEST_REFUSED", [uses(available)]],
    ["answers twice", "twice", 1, "REQUEST_REFUSED", []],
  ] as const)("is ended when it %s", async (_name, mode, sent, reason, script) => {
    world.claude.script([...script]);
    expect(await run({ mode })).toMatchObject({ state: "FAILED", reason, answer: null });
    expect(world.claude.asked).toHaveLength(sent);
  });

  it("is ended at a tool of another place", async () => {
    world.claude.script([uses(["my_money", { include: ["ACCOUNT"] }])]);
    expect(await run()).toMatchObject({ state: "FAILED", reason: "TOOL_UNKNOWN", answer: null });
    expect(world.claude.asked).toHaveLength(1);
  });

  it("gets no fifth request", async () => {
    world.claude.script([], uses(available));
    expect(await run()).toMatchObject({ state: "FAILED", reason: "TURN_LIMIT", answer: null });
    expect(world.claude.asked).toHaveLength(4);
  });

  it("gets no fifth request when one that cost nothing was sent again", async () => {
    world.claude.script([status(529)], uses(available));
    expect(await run()).toMatchObject({ reason: "TURN_LIMIT", answer: null });
    expect(world.claude.asked).toHaveLength(4);
  });

  it("gets no sixth tool", async () => {
    let ran = 0;
    world.claude.script([uses(available, available, available, available, available, available)]);
    expect(await run({ tools: { run: async () => { ran++; return refused("NOT_SET_UP"); } } })).toMatchObject({ reason: "TURN_LIMIT", answer: null });
    expect(ran).toBe(5);
    expect(world.claude.asked).toHaveLength(1);
  });
});
