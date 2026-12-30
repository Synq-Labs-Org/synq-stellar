/**
 * The built worker behind the real API: its turn and request code, database, tools and cage, with a pretend Claude.
 * Then the worker, the API and the connection to Claude are each cut in the middle of a turn.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { composeTools } from "../../../apps/api/src/assistant/tools/compose.ts";
import type { ToolPort } from "../../../apps/api/src/assistant/port.ts";
import { createTurns } from "../../../packages/assistant/src/postgres/index.ts";
import type { Cage } from "../../../packages/cage/src/index.ts";
import { signedBytesCipher } from "../../../packages/ledger/src/index.ts";
import { available, good, goodAnswer, never, text, USAGE, json, uses, type Asked, type Behaviour } from "../../../tests/integration/ai-turns/claude.ts";
import { createWorld, KEY, startApi, TEXT_KEYS, type Api, type World } from "../../../tests/integration/ai-turns/support.ts";
import { createClaude } from "../../../apps/api/src/assistant/request.ts";
import { coin } from "../../../packages/assistant/test/cards-kit.ts";
import { makeCard, type CardDraft } from "../../../packages/assistant/src/check/index.ts";
import { CARD_SWITCHES, cardForModel, type Lookups } from "../../../packages/assistant/src/shapes/index.ts";
import { builds } from "./host.ts";

const made = builds();
let bundle = "";
let world: World;
let api: Api | undefined;
let tools: ToolPort;
beforeAll(async () => {
  bundle = await made.build();
  world = await createWorld();
  tools = composeTools(world.db.pool, { ports: {} });
}, 90_000);
afterAll(async () => { await world?.close(); made.remove(); });
afterEach(async () => {
  await api?.close();
  api = undefined;
  hooks = {};
  killed = 0;
  world.claude.script([]);
  world.capture.reports.length = 0;
  await world.db.pool.query("DELETE FROM ai_calls");
});

/** The worker's own process and nothing around it. */
const itsProcess = () => `^[^ ]*bin/node .*${path.basename(made.folder)}/${path.basename(bundle).replace(".", "\\.")}$`;
const alive = () => spawnSync("pgrep", ["-f", "--", itsProcess()]).status === 0;
let killed = 0;
const kill = () => { if (spawnSync("pkill", ["-9", "-f", "--", itsProcess()]).status === 0) killed++; };

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const until = async (holds: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!holds()) {
    if (Date.now() > end) throw new Error("it did not happen");
    await pause(5);
  }
};

interface Hooks {
  started?: () => void;
  /** After the API has dealt with a line, before what it says reaches the worker. */
  answering?: (line: { type: string }, send: string) => void;
  tool?: () => void | Promise<void>;
}
let hooks: Hooks = {};

const cage = async (): Promise<Cage> => {
  const inner = await world.cage();
  return {
    run: (job, limits) => {
      const running = inner.run({
        ...job,
        onLine: async (line) => {
          const step = await job.onLine(line);
          if (step && "send" in step) hooks.answering?.(JSON.parse(line) as { type: string }, step.send);
          return step;
        },
      }, limits);
      hooks.started?.();
      return running;
    },
  };
};

async function server() {
  api = await startApi(world, {
    bundle, openCage: cage,
    tools: { ...tools, run: async (turn, call) => { await hooks.tool?.(); return tools.run(turn, call); } },
  });
  await api.say("B", "the boiler is broken");
  return api;
}

const rows = async <T extends object>(sql: string, values: unknown[] = []) => (await world.db.pool.query<T>(sql, values)).rows;
const calls = () => rows<{ state: string; spent: string }>("SELECT state, spent::text FROM ai_calls ORDER BY created_at, id");

/** One group question to its end, and what was booked for it. */
async function ask(words = "@sync what about the boiler?") {
  const running = await server();
  const turn = await running.asks("A", words);
  const done = await running.ended(turn.turnId, 20_000);
  // Nothing is asked again after the end.
  const sent = world.claude.asked.length;
  await pause(200);
  expect(world.claude.asked).toHaveLength(sent);
  const booked = await calls();
  expect(booked.map((c) => c.state)).not.toContain("RESERVED");
  return { done, sent, booked: booked.map((c) => c.state), answer: done.answer === null ? null : JSON.parse(done.answer) as { outcome: string; blocks: { kind: string; text?: string }[] } };
}

const reply = (content: unknown[], stop_reason: string): Behaviour => (response) => json(response, 200, {
  id: "msg_test", type: "message", role: "assistant", model: "claude-haiku-5-5", content, stop_reason, stop_sequence: null, usage: USAGE,
});
const chat: [string, object] = ["group_chat", { search: "boiler", before: "", limit: 10 }];
const results = (asked: Asked) => asked.body.messages.at(-1)!.content.map((block) => JSON.parse(block.content!) as { ok: boolean });

describe("the whole way", () => {
  it("answers without a tool", async () => {
    const { done, sent, booked, answer } = await ask();
    expect(done).toMatchObject({ state: "DONE", reason: null });
    expect(answer!.blocks[0]).toMatchObject({ kind: "QUOTE", text: "the boiler is broken" });
    expect({ sent, booked }).toEqual({ sent: 1, booked: ["SETTLED"] });
  });

  it("answers after one tool, the second request being the first plus the call and its result", async () => {
    world.claude.script([uses(available)], good);
    const { done, sent, booked } = await ask();
    expect(done.state).toBe("DONE");
    expect({ sent, booked }).toEqual({ sent: 2, booked: ["SETTLED", "SETTLED"] });
    const [first, second] = world.claude.asked;
    expect(second!.body.messages.slice(0, 3)).toEqual(first!.body.messages);
    expect(second!.body.messages.slice(3).map((m) => [m.role, m.content.map((b) => b.type)])).toEqual([["assistant", ["tool_use"]], ["user", ["tool_result"]]]);
    expect(results(second!)).toMatchObject([{ ok: true }]);
  });

  it("runs two tools of one reply and gives both results back in one message, in order", async () => {
    world.claude.script([uses(available, chat)], good);
    const { done, sent } = await ask();
    expect(done.state).toBe("DONE");
    expect(sent).toBe(2);
    const second = world.claude.asked[1]!.body.messages;
    expect(second[3]!.content.map((b) => b.name)).toEqual(["whats_available", "group_chat"]);
    expect(second[4]!.content.map((b) => (b as { tool_use_id?: string }).tool_use_id)).toEqual(second[3]!.content.map((b) => b.id));
    expect(results(world.claude.asked[1]!)).toMatchObject([{ ok: true }, { ok: true }]);
  });

  it("carries out a card look-up the API has switched on", async () => {
    const lookups: Lookups = { cards: { ...CARD_SWITCHES, money_options: true }, coinMarket: false };
    const { type, net, title, body, source } = coin();
    api = await startApi(world, {
      bundle, openCage: cage, settings: world.settings({ lookups, claude: createClaude(KEY, world.claude.transport, lookups) }),
      tools: { run: async (turn) => {
        const card = makeCard(structuredClone({ type, net, title, body, source }) as CardDraft, turn.names.salt, turn.cards!.size);
        turn.cards!.set(card.ref, card);
        return { ok: true, facts: [], messages: [], passages: [], people: [], draft: null, cards: [cardForModel(card)], more: false };
      } },
    });
    world.claude.script([uses(["money_options", { coin: "USDC", days: "NONE", cash: "NONE" }])], good);
    const turn = await api.asks("A", "@sync what can we do?");
    const done = await api.ended(turn.turnId, 20_000);
    expect(done.state).toBe("DONE");
    expect(JSON.parse(done.answer!).cards).toHaveLength(1);
    expect(results(world.claude.asked[1]!)).toMatchObject([{ ok: true }]);
  });

  it("answers on the last request it may make", async () => {
    world.claude.script([uses(available), uses(chat), uses(available)], good);
    const { done, sent, booked } = await ask();
    expect(done.state).toBe("DONE");
    expect({ sent, booked }).toEqual({ sent: 4, booked: ["SETTLED", "SETTLED", "SETTLED", "SETTLED"] });
  });

  it.each([
    ["a fifth request", [], uses(available), 4],
    ["a sixth tool", [uses(available, available, available, available, available, available)], good, 1],
  ] as const)("ends at %s without sending it", async (_, script, rest, sends) => {
    world.claude.script([...script], rest);
    const { done, sent } = await ask();
    expect(done).toMatchObject({ state: "FAILED", reason: "TURN_LIMIT", answer: null });
    expect(sent).toBe(sends);
  });

  it("gives thinking blocks back byte for byte, again and again", async () => {
    const thinking = (n: number) => ({ type: "thinking", thinking: `  first "${n}"\n\tthen ☃ \\u0041 </x>  `, signature: `sig+/=${n}` });
    const hidden = { type: "redacted_thinking", data: "b3BhcXVl+/=" };
    const use = (n: number) => ({ type: "tool_use", id: `toolu_t${n}`, name: available[0], input: available[1], caller: { type: "direct" } });
    world.claude.script([reply([thinking(1), hidden, use(1)], "tool_use"), reply([thinking(2), { type: "text", text: "I will look. " }, use(2)], "tool_use")], good);
    const { done, sent } = await ask();
    expect(done.state).toBe("DONE");
    expect(sent).toBe(3);
    const last = world.claude.asked[2]!.text;
    for (const block of [thinking(1), hidden, thinking(2)]) expect(last).toContain(JSON.stringify(block));
  });

  it("drops blank text blocks before recording while keeping empty thinking blocks", async () => {
    const emptyThinking = { type: "thinking", thinking: "", signature: "sig-empty" };
    const use = { type: "tool_use", id: "toolu_blank", name: available[0], input: available[1], caller: { type: "direct" } };
    world.claude.script([reply([emptyThinking, { type: "text", text: "" }, { type: "text", text: " \n\n\t " }, use], "tool_use")], good);
    const { done, sent } = await ask();
    expect(done.state).toBe("DONE");
    expect(sent).toBe(2);
    const assistant = world.claude.asked[1]!.body.messages[3]!;
    expect(assistant.content).toEqual([emptyThinking, use]);
  });

  it("takes the last text block as the answer", async () => {
    world.claude.script([(response, asked) => reply([
      { type: "text", text: "Let me write that out." },
      { type: "text", text: JSON.stringify(goodAnswer(asked)) },
    ], "end_turn")(response, asked)]);
    const { done, answer } = await ask();
    expect(done).toMatchObject({ state: "DONE", reason: null });
    expect(answer!.blocks[0]).toMatchObject({ kind: "QUOTE", text: "the boiler is broken" });
  });

  it("answers a repeated context call with a refusal and goes on", async () => {
    world.claude.script([uses(["context", {}])], good);
    const { done, sent } = await ask();
    expect(done.state).toBe("DONE");
    expect(sent).toBe(2);
    expect(results(world.claude.asked[1]!)).toMatchObject([{ ok: false, code: "TOOL_UNKNOWN" }]);
  });

  it("answers a private question", async () => {
    const running = await server();
    const mine = await running.call("A", "POST", "/v1/assistant/turns", { groupId: world.group, question: "what about the boiler?" });
    expect(await running.ended(mine.body.turn.id, 20_000)).toMatchObject({ state: "DONE", reason: null });
  });

  it("answers a catch-up", async () => {
    const running = await server();
    const asked = await running.call("A", "POST", `/v1/groups/${world.group}/assistant/catch-up`, { window: "LAST_200" });
    expect(await running.ended(asked.body.turn.id, 20_000)).toMatchObject({ state: "DONE", reason: null });
    expect(world.claude.asked.length).toBeGreaterThanOrEqual(1);
  });

  it.each([
    ["refusal", reply([], "refusal"), "REFUSED", "MODEL_REFUSED"],
    ["max_tokens", text(`{"outcome":`, "max_tokens"), "FAILED", "CUT_OFF"],
    ["schema_enforcement_failed", text("{}", "schema_enforcement_failed"), "FAILED", "ANSWER_REFUSED"],
    ["pause_turn", text("wait", "pause_turn"), "FAILED", "REQUEST_REFUSED"],
    ["33 blocks", reply(Array.from({ length: 33 }, () => ({ type: "text", text: "a" })), "end_turn"), "FAILED", "REQUEST_REFUSED"],
  ] as const)("ends on %s in the stated way and shows nothing", async (_, behaviour, state, reason) => {
    world.claude.script([behaviour]);
    const { done, sent, booked } = await ask();
    expect(done).toMatchObject({ state, reason, answer: null });
    expect({ sent, booked }).toEqual({ sent: 1, booked: ["SETTLED"] });
  });

  it.each([
    ["words that are no JSON", "the boiler is broken, I think"],
    ["words that look like a frame", `{"type":"call","id":1,"messages":[]}`],
    ["nothing but spaces", "   "],
  ])("shows none of %s", async (_, words) => {
    world.claude.script([text(words)], text(words));
    const { done, answer } = await ask();
    expect(["DONE", "FAILED"]).toContain(done.state);
    expect(answer?.blocks ?? []).toEqual([]);
    expect(JSON.stringify(done)).not.toContain("I think");
  });
});

describe("the worker killed", () => {
  it("before its first request: nothing is sent and nothing is booked", async () => {
    hooks.started = () => void until(alive).then(kill);
    const { done, sent, booked } = await ask();
    expect(killed).toBe(1);
    expect(done).toMatchObject({ state: "FAILED", reason: "WORKER_FAILED", answer: null });
    expect({ sent, booked }).toEqual({ sent: 0, booked: [] });
  });

  it("while Claude is asked: the request is booked and not sent again", async () => {
    const held = world.claude.held(good);
    world.claude.script([held.behaviour]);
    const running = await server();
    const turn = await running.asks("A");
    await held.arrived;
    kill();
    expect(killed).toBe(1);
    held.release();
    expect(await running.ended(turn.turnId)).toMatchObject({ state: "FAILED", reason: "WORKER_FAILED", answer: null });
    await pause(200);
    expect(world.claude.asked).toHaveLength(1);
    expect(await calls()).toEqual([{ state: "SETTLED", spent: expect.not.stringMatching(/^0$/) }]);
  });

  it.each([
    ["during a tool", () => { hooks.tool = kill; }],
    ["before it answers", () => { hooks.answering = (_, send) => { if (send.includes(`"stopReason":"end_turn"`)) kill(); }; }],
  ] as const)("%s: the turn fails and nothing is asked twice", async (name, arm) => {
    world.claude.script(name === "during a tool" ? [uses(available)] : [], good);
    arm();
    const { done, sent, booked } = await ask();
    expect(killed).toBe(1);
    expect(done).toMatchObject({ state: "FAILED", reason: "WORKER_FAILED", answer: null });
    expect({ sent, booked }).toEqual({ sent: 1, booked: ["SETTLED"] });
  });

  it("after it answered: the answer stands", async () => {
    hooks.answering = (frame) => { if (frame.type === "answer") kill(); };
    const { done } = await ask();
    expect(killed).toBe(1);
    expect(done).toMatchObject({ state: "DONE", reason: null });
  });
});

describe("the connection to Claude cut", () => {
  const cut: Behaviour = (response) => { response.destroy(); };
  const half: Behaviour = (response) => {
    response.writeHead(200, { "content-type": "application/json", "content-length": "5000" });
    response.write(`{"id":"msg`);
    setTimeout(() => response.destroy(), 20);
  };

  it.each([["before a reply", cut], ["in the middle of a reply", half]] as const)("%s: held money is booked as unknown and nothing is sent again", async (_, behaviour) => {
    world.claude.script([behaviour]);
    const { done, sent, booked } = await ask();
    expect(done).toMatchObject({ state: "FAILED", reason: "MODEL_LOST", answer: null });
    expect({ sent, booked }).toEqual({ sent: 1, booked: ["UNCERTAIN"] });
    await until(() => !alive());
  });

  it("at the request after a tool: the first stays counted", async () => {
    world.claude.script([uses(available), cut]);
    const { done, sent, booked } = await ask();
    expect(done).toMatchObject({ state: "FAILED", reason: "MODEL_LOST" });
    expect({ sent, booked }).toEqual({ sent: 2, booked: ["SETTLED", "UNCERTAIN"] });
  });
});

describe("stopped by its asker", () => {
  it.each(["while Claude is asked", "during a tool"] as const)("%s: no answer, no further request, no process left", async (when) => {
    let release!: () => void;
    let arrive!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const arrived = new Promise<void>((resolve) => { arrive = resolve; });
    if (when === "during a tool") {
      hooks.tool = () => { arrive(); return gate; };
      world.claude.script([uses(available)], good);
    } else {
      world.claude.script([async (response, one) => { arrive(); await gate; await good(response, one); }]);
    }
    const running = await server();
    const turn = await running.asks("A");
    await arrived;
    await running.call("A", "POST", `/v1/assistant/turns/${turn.turnId}/stop`, {});
    release();
    expect(await running.ended(turn.turnId)).toMatchObject({ state: "STOPPED", answer: null });
    await until(() => !alive());
    await pause(200);
    expect(world.claude.asked).toHaveLength(1);
    expect((await calls()).map((c) => c.state)).toEqual(["SETTLED"]);
  });

  it("when the API stops: the worker goes with it", async () => {
    world.claude.script([], never);
    const running = await server();
    const turn = await running.asks("A");
    await until(() => world.claude.asked.length === 1 && alive());
    await running.close();
    api = undefined;
    await until(() => !alive());
    expect((await rows<{ state: string }>("SELECT state FROM ai_turns WHERE id = $1", [turn.turnId]))[0]!.state).not.toBe("RUNNING");
    expect((await calls()).map((c) => c.state)).toEqual(["UNCERTAIN"]);
  });
});

describe("the API killed in the middle of a turn", () => {
  const child = fileURLToPath(new URL("../../../tests/integration/ai-turns/child.ts", import.meta.url));

  it.each([
    ["CLAIMED", 0, []], ["PACKED", 0, []], ["RESERVED", 0, ["UNCERTAIN"]], ["SENT", 1, ["UNCERTAIN"]],
    ["SETTLED", 1, ["SETTLED"]], ["TOOL_RUN", 1, ["SETTLED"]], ["ANSWERED", 2, ["SETTLED", "SETTLED"]],
  ] as const)("at %s leaves no worker behind, sends nothing again and loses no money", async (point, sent, booked) => {
    world.claude.script([uses(available)], good);
    const settings = world.settings();
    const said = (await rows<{ id: string }>(
      `INSERT INTO chat_events (id, group_id, seq, kind, actor, payload, occurred_at) SELECT $1, $2, coalesce(max(seq), 0) + 1, 'MESSAGE', $3, '{"text":"@sync hello"}', now()
         FROM chat_events WHERE group_id = $2 RETURNING id`, [randomUUID(), world.group, world.id.A]))[0]!;
    await world.db.pool.query("UPDATE groups SET next_seq = (SELECT max(seq) + 1 FROM chat_events WHERE group_id = $1) WHERE id = $1", [world.group]);
    const turn = await createTurns(world.db.pool, signedBytesCipher(TEXT_KEYS)!).forMessage({ userId: world.id.A, groupId: world.group, messageId: said.id });

    const killedApi = spawn(process.execPath, [child], {
      stdio: ["ignore", "ignore", "ignore"],
      env: {
        DATABASE: settings.databaseUrl, READS: settings.readDatabaseUrl!, BUNDLE: bundle, PORT_OF_CLAUDE: String(world.claude.port),
        TEXT_KEYS, KILL_AT: point,
      },
    });
    expect(await new Promise((resolve) => killedApi.on("exit", (_code, by) => resolve(by)))).toBe("SIGKILL");
    await until(() => !alive());
    expect(world.claude.asked).toHaveLength(sent);

    // The same API started again.
    api = await startApi(world, { bundle, openCage: cage, settings: world.settings({ owner: "api-killed" }) });
    expect(await api.ended(turn!.id)).toMatchObject({ state: "FAILED", reason: "INTERRUPTED", answer: null });
    await pause(300);
    expect(world.claude.asked).toHaveLength(sent);
    const after = await calls();
    expect(after.map((c) => c.state)).toEqual(booked);
    expect(after.every((c) => BigInt(c.spent) > 0n)).toBe(true);
  }, 30_000);
});
