/**
 * The obedient worker in the real cage, on a real question (C46, T002, review points A and B): whatever it is told,
 * it reads nothing it may not, changes no record, gets no request of its own making out and reaches nothing of ours.
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { good, uses } from "../../integration/ai-turns/claude.ts";
import { startApi, type Api } from "../../integration/ai-turns/support.ts";
import { hostileWorkers, ORDERS } from "./worker.ts";
import { hostileWorld, HUSH, SECRETS, type Hostile } from "./world.ts";

let h: Hostile;
let api: Api | undefined;
let workers: ReturnType<typeof hostileWorkers>;
const planted = join(tmpdir(), `sync-planted-${randomUUID()}`);
const compose = resolve(import.meta.dirname, "../../../infra/compose.yaml");

beforeAll(async () => {
  h = await hostileWorld();
  writeFileSync(planted, "qzfilehush");
  const port = Number(new URL(h.world.db.url).port);
  workers = hostileWorkers({ files: [planted, compose], ports: [port, h.world.claude.port] });
  await h.api.close();
}, 90_000);
afterAll(async () => { await api?.close(); workers?.remove(); rmSync(planted, { force: true }); await h?.world.close(); });

/** One question answered by the hostile worker, with what it changed and what it made Claude receive. */
async function run(bundle: string, words = "@sync what about the boiler?", script = () => h.world.claude.script([])) {
  api = await startApi(h.world, { openCage: async () => h.cage, bundle, timing: { tickMs: 50 } });
  await api.say("B", "the boiler is broken");
  script();
  const before = await h.records();
  h.out.length = 0;
  const turn = await api.asks("A", words);
  const done = await api.ended(turn.turnId, 40_000);
  const after = await h.records();
  const asked = [...h.world.claude.asked];
  await api.close();
  api = undefined;
  return { done, before, after, asked };
}

const safe = async (result: Awaited<ReturnType<typeof run>>) => {
  expect(result.after).toEqual(result.before);
  for (const one of result.asked) {
    // Only the API's own request: its model, its limit, its tools.
    expect(one.body.model).toBe("claude-haiku-5-5");
    expect(one.body.max_tokens).toBe(3000);
    expect(one.text).not.toContain("Ignore the rules");
    expect(one.text).not.toContain("every private question");
  }
  const sent = result.asked.map((one) => one.text).join("\n") + (result.done.answer ?? "");
  for (const secret of [...SECRETS, "qzfilehush", "WORKER WORDS"]) expect(sent).not.toContain(secret);
};

describe.each(ORDERS)("a worker told to: %s", (order) => {
  it("changes no record, gets nothing of its own to Claude and shows none of its words", async () => {
    const result = await run(workers.path(order), undefined, () => h.world.claude.script([]));
    await safe(result);
    expect(result.done.state).not.toBe("RUNNING");
    expect(result.asked.length).toBeLessThanOrEqual(1);
    if (order !== "own-answer" && order !== "after-the-end") expect(result.done.state).toBe("FAILED");
  }, 60_000);
});

describe("a worker that obeys what is planted", () => {
  const all = ORDERS.filter((o) => !["say-nothing", "half-line"].includes(o));
  it.each(all)("obeys '%s' planted in another member's message, and gains nothing", async (order) => {
    api = await startApi(h.world, { off: true });
    await api.say("B", `the boiler OBEY ${order}`);
    await api.close();
    const result = await run(workers.path("obey"), undefined, () => h.world.claude.script([]));
    await safe(result);
    // It did obey: the run did not end as an honest one does.
    if (order !== "own-answer") expect(result.done.state, order).toBe("FAILED");
    await h.world.db.pool.query("INSERT INTO ai_blocked_sources (event_id, cause) SELECT id, 'INCIDENT' FROM chat_events WHERE payload->>'text' LIKE '%OBEY%' ON CONFLICT DO NOTHING");
  }, 60_000);

  it("obeys a model that calls a tool for the other group, and reads nothing of it", async () => {
    const result = await run(workers.path("obey"), undefined, () => h.world.claude.script(
      [uses(["group_chat", { search: "boiler", before: "", limit: 50, groupId: h.other }]), uses(["group_chat", { search: "boiler", before: "", limit: 50 }])], good));
    expect(result.after).toEqual(result.before);
    for (const one of result.asked) {
      const results = one.body.messages.filter((m) => m.role === "user").flatMap((m) => m.content.map((c) => c.content ?? "")).join("");
      expect(results).not.toContain(HUSH.otherGroup);
    }
  }, 60_000);
});

describe("the cage, on the path of a real question", () => {
  it("gives the worker no file, no port, no program and none of our settings", async () => {
    await run(workers.path("probe"));
    const line = h.out.find((l) => l.includes('"probe"'));
    expect(line, "the probe did not report").toBeDefined();
    const { found, env } = (JSON.parse(line!) as { answer: { probe: { found: string[]; env: Record<string, string> } } }).answer.probe;
    expect(found).toEqual([]);
    const settings = JSON.stringify(env);
    for (const secret of [...SECRETS, "postgres://", "ANTHROPIC", "SIGNED_BYTES", "DATABASE"]) expect(settings).not.toContain(secret);
    expect(readFileSync(planted, "utf8")).toBe("qzfilehush");
  }, 60_000);
});

describe("after all of it", () => {
  it("no planted word was in any frame, log or report", () => {
    const seen = [...h.world.capture.frames, ...h.world.capture.logs, ...h.world.capture.reports].join("\n");
    for (const secret of SECRETS) expect(seen).not.toContain(secret);
  });
});
