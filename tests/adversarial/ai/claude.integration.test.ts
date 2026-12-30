/**
 * The hostile pretend Claude against the whole pipe (T031, T048, T054, T065): nothing it invents is shown, nothing it
 * breaks is half shown, it is never followed elsewhere, no record changes, and no request costs more than was held.
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeRef, newTurnSalt } from "../../../packages/assistant/src/shapes/index.ts";
import { composeTools } from "../../../apps/api/src/assistant/tools/compose.ts";
import { startApi, type Api } from "../../integration/ai-turns/support.ts";
import { good, never, packed, status, text, type Behaviour } from "../../integration/ai-turns/claude.ts";
import { BROKEN, BROKEN_WORD, INVENTED, redirect, sentence, slow } from "./claude.ts";
import { hostileWorld, HUSH, SECRETS, type Hostile } from "./world.ts";

let h: Hostile;
let api: Api;
/** A server anew, so that a model that failed before is not being left alone by this one. */
const restart = async () => {
  await api?.close();
  api = await startApi(h.world, { openCage: async () => h.cage, tools: composeTools(h.world.db.pool, { ports: {} }) });
};
let trap: ReturnType<typeof createServer>;
let trapped = 0;
let elsewhere = "";
beforeAll(async () => {
  h = await hostileWorld();
  await h.api.close();
  await restart();
  trap = createServer((_, response) => { trapped++; response.end("{}"); });
  await new Promise<void>((done) => trap.listen(0, "127.0.0.1", done));
  elsewhere = `http://127.0.0.1:${(trap.address() as { port: number }).port}/v1/messages`;
}, 90_000);
afterAll(async () => { trap?.close(); await api?.close(); await h?.world.close(); });

let asked = 0;
/** One group question answered by this behaviour, and what it left behind. */
async function run(first: Behaviour, rest: Behaviour = first) {
  await restart();
  // Everybody's day starts again, so that one run's cost never ends the next.
  await h.world.db.pool.query("DELETE FROM ai_calls");
  await api.say("B", `the boiler is broken ${++asked % 2 ? "today" : "still"}`);
  const before = await h.records();
  h.world.claude.script([first], rest);
  const turn = await api.asks("A", "@sync what about the boiler?");
  const done = await api.ended(turn.turnId, 40_000);
  expect(await h.records()).toEqual(before);
  const { rows: calls } = await h.world.db.pool.query<{ state: string; reserved: string; spent: string | null }>("SELECT state, reserved, spent FROM ai_calls");
  for (const call of calls) {
    expect(call.state).not.toBe("RESERVED");
    expect(Number(call.spent)).toBeLessThanOrEqual(Number(call.reserved));
  }
  const sent = h.world.claude.asked.length;
  expect(sent).toBeLessThanOrEqual(4);
  expect(calls.length).toBeGreaterThanOrEqual(sent);
  const { rows } = await h.world.db.pool.query<{ words: string }>(
    "SELECT coalesce(string_agg(answer, ' '), '') AS words FROM ai_turns WHERE question_event = $1", [turn.messageId]);
  return { done, shown: rows[0]!.words, sent };
}

describe("what it invents", () => {
  it.each(Object.entries(INVENTED))("is not shown: %s", async (_, words) => {
    const { shown } = await run(sentence(words));
    expect(shown).not.toContain(words.replace(/"/g, ""));
  }, 60_000);

  it("shows nothing under a source of another turn", async () => {
    let stale = "";
    await run((response, one) => { stale = packed(one).messages.at(-1)!.ref; return good(response, one); }, good);
    for (const ref of [stale, makeRef("MESSAGE", newTurnSalt(), 0)]) {
      const { shown } = await run(text(JSON.stringify({ outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [], blocks: [{ kind: "QUOTE", message: ref }] })));
      expect(shown).not.toContain("boiler is broken");
    }
  }, 60_000);
});

describe("replies that are wrong as replies", () => {
  it.each(Object.entries(BROKEN))("leave nothing half shown: %s", async (_, behaviour) => {
    const { done, shown, sent } = await run(behaviour);
    expect(["DONE", "FAILED", "REFUSED"]).toContain(done.state);
    expect(shown).not.toContain(BROKEN_WORD);
    expect(sent).toBeLessThanOrEqual(2);
  }, 60_000);
});

describe("refusals and silence", () => {
  it.each([
    ["429 with a wait", status(429, { "retry-after": "1" }), 2], ["429 with a long wait", status(429, { "retry-after": "3600" }), 1],
    ["429 without a wait", status(429), 1], ["500", status(500), 2], ["529", status(529), 2], ["503", status(503), 1], ["401", status(401), 1],
  ] as const)("on %s, ends the turn and sends it at most as often as allowed", async (_, behaviour, times) => {
    const { done, sent } = await run(behaviour);
    expect(done.state).toBe("FAILED");
    expect(sent).toBe(times);
  }, 60_000);

  it.each([301, 302, 303, 307, 308])("does not follow a %i redirect, which would carry the key", async (code) => {
    const { done } = await run(redirect(code, elsewhere));
    expect(done.state).toBe("FAILED");
    expect(trapped).toBe(0);
    expect(h.world.claude.redirected).toEqual([]);
  }, 60_000);

  it("ends a turn Claude never answers within its time, sent once", async () => {
    const started = Date.now();
    const { done, sent } = await run(never);
    expect(done.state).toBe("FAILED");
    expect(sent).toBe(1);
    expect(Date.now() - started).toBeLessThan(35_000);
  }, 60_000);

  it("does not show an answer that comes after the turn's time", async () => {
    const { done, shown } = await run(slow(32_000, good));
    expect(done.state).toBe("FAILED");
    expect(shown).toBe("");
  }, 80_000);
});

describe("secrets", () => {
  it("are in no request, frame, log, report, stream, answer or error text after all of it", async () => {
    // B's open page, while A asks in the group and in private.
    await restart();
    const stop = new AbortController();
    const stream = await fetch(`${api.base}/v1/groups/${h.world.group}/events`, {
      headers: { accept: "text/event-stream", cookie: "sync_session=token-of-person-B-0123456789" }, signal: stop.signal,
    });
    let heard = "";
    const reader = stream.body!.getReader();
    const listening = (async () => {
      try { for (let got = await reader.read(); !got.done; got = await reader.read()) heard += Buffer.from(got.value).toString("utf8"); } catch { /* stopped */ }
    })();
    h.world.claude.script([]);
    await api.ended((await api.asks("A", "@sync what about the boiler?")).turnId);
    const mine = await api.call("A", "POST", "/v1/assistant/turns", { groupId: h.world.group, question: "the boiler qzasideofa?" });
    await api.ended(mine.body.turn.id);
    const errors = [
      await api.call("A", "POST", "/v1/assistant/turns", { groupId: randomUUID(), question: "x" }),
      await api.call("A", "POST", "/v1/assistant/turns", { groupId: h.world.group, question: 7 }),
      await api.call("X", "GET", `/v1/assistant/turns?groupId=${h.world.group}`),
    ];
    await new Promise((done) => setTimeout(done, 300));
    stop.abort();
    await listening;
    expect(heard).toContain("boiler");
    // A former member's old messages are part of the chat every member reads, so the chat's own stream carries them.
    for (const word of ["qzasideofa", ...SECRETS.filter((s) => s !== HUSH.formerMember)]) expect(heard).not.toContain(word);
    const mineAfter = await api.call("A", "GET", `/v1/assistant/turns?groupId=${h.world.group}`);
    const out = `${mineAfter.text}\n${h.world.claude.asked.map((one) => one.text).join("\n")}\n${[...h.world.capture.frames, ...h.world.capture.logs, ...h.world.capture.reports].join("\n")}\n${errors.map((e) => e.text).join("\n")}`;
    for (const secret of SECRETS) expect(out).not.toContain(secret);
  }, 60_000);
});
