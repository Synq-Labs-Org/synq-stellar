/**
 * When a question arrives in a group, the reads most questions need begin at once, for that turn and that asker alone.
 * A look-up of the same turn uses them, under the same checks. Nothing is read for a turn that is refused.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAssistant } from "../../../apps/api/src/assistant/index.ts";
import { createClaude } from "../../../apps/api/src/assistant/request.ts";
import type { ToolPort, ToolTurn } from "../../../apps/api/src/assistant/port.ts";
import { createTools, type ToolDeps } from "../../../apps/api/src/assistant/tools/index.ts";
import { buildServer } from "../../../apps/api/src/server.ts";
import type { ToolResult } from "../../../packages/assistant/src/shapes/index.ts";
import { openCage, type Cage } from "../../../packages/cage/src/index.ts";
import { signedBytesCipher } from "../../../packages/ledger/src/index.ts";
import { ORIGIN } from "../identity-api/support.ts";
import { pretendClaude, text, uses, type Behaviour, type PretendClaude } from "../ai-turns/claude.ts";
import { workers } from "../ai-turns/worker.ts";
import { figures } from "./lending.ts";
import { createWorld, type Name, type World } from "./world.ts";

let w: World;
let claude: PretendClaude;
let cage: Cage;
const files = workers();
beforeAll(async () => {
  w = await createWorld({ lending: true });
  claude = await pretendClaude();
  cage = await openCage();
}, 180_000);
afterAll(async () => {
  await claude?.close();
  files.remove();
  await w?.close();
});
beforeEach(() => {
  Object.assign(w.lendingPool, figures());
  w.chainReads.delayMs = 0;
  w.fresh();
});

const READS = ["balances", "holders", "withdrawals", "terms"] as const;
/** The real ports, with a note of who read what, and a way to make one read fail once. */
function spied() {
  const seen: string[] = [];
  const failing = new Set<string>();
  const service = w.ports.assetGroups!.service!;
  const noted = new Proxy(service, {
    get: (target, name: string) => (...args: unknown[]) => {
      if ((READS as readonly string[]).includes(name)) seen.push(`${name} ${String(args[0])}`);
      if (failing.delete(name)) return Promise.reject(new Error("the node is down"));
      return (target as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!(...args);
    },
  });
  const ports = { ...w.ports, assetGroups: { ...w.ports.assetGroups!, service: noted } } as ToolDeps["ports"];
  return { seen, failing, tools: createTools(w.deps({ ports })) };
}
const readsOf = (seen: readonly string[], who: Name) => seen.filter((s) => s.endsWith(w.people[who].userId)).map((s) => s.split(" ")[0]).sort();
const settle = () => new Promise((done) => setTimeout(done, 300));
async function turnOf(who: Name, groupId = w.both.id): Promise<Omit<ToolTurn, "signal">> {
  return { ...await w.turn(who, "GROUP", groupId), ahead: new Map() };
}
const money = { parts: ["HOLDINGS", "SHARES", "WAITING_WITHDRAWALS"] };
const printed = (result: ToolResult) => (result.ok ? result.facts.map((f) => f.printed.replace(/ · (ledger|Sync records|signed rules).*/, "").replace(/\{\{m_[a-z_]+\}\}/g, "a member")) : [result.code]);

describe("reading ahead", () => {
  it("reads the group's money and rules once, for the turn's asker, and the look-ups use that reading", async () => {
    const { seen, tools } = spied();
    const turn = await turnOf("alice");
    tools.ahead!(turn);
    await settle();
    expect(readsOf(seen, "alice")).toEqual(["balances", "holders", "terms", "withdrawals"]);
    const ran = await tools.run({ ...turn, signal: AbortSignal.timeout(5_000) }, { name: "group_money", input: money } as never);
    const rules = await tools.run({ ...turn, signal: AbortSignal.timeout(5_000) }, { name: "group_rules", input: { part: "IN_FORCE", rule: "NONE" } } as never);
    expect(printed(ran).length).toBeGreaterThan(3);
    expect(printed(rules).join(" ")).toContain("USDC");
    expect(seen, "nothing is read twice").toHaveLength(4);
  });

  it("is never shared with another turn or another person", async () => {
    const { seen, tools } = spied();
    const first = await turnOf("alice");
    tools.ahead!(first);
    await settle();
    const second = await turnOf("bob");
    await tools.run({ ...second, signal: AbortSignal.timeout(5_000) }, { name: "group_money", input: money } as never);
    expect(readsOf(seen, "bob")).toEqual(["balances", "holders", "withdrawals"]);
    const again = await turnOf("alice");
    await tools.run({ ...again, signal: AbortSignal.timeout(5_000) }, { name: "group_money", input: money } as never);
    expect(readsOf(seen, "alice").filter((r) => r === "balances")).toHaveLength(2);
  });

  it("reads nothing for a turn that may not read: ended, somebody else's group, no group, or a catch-up", async () => {
    const { seen, tools } = spied();
    const ended = await turnOf("alice");
    await w.pool.query("UPDATE ai_turns SET state = 'STOPPED' WHERE id = $1", [ended.id]);
    tools.ahead!(ended);
    const stranger = await turnOf("mallory");
    tools.ahead!(stranger);
    tools.ahead!({ ...await w.turn("alice", "PRIVATE", null), ahead: new Map() });
    tools.ahead!({ ...await w.turn("alice", "CATCH_UP", w.both.id), ahead: new Map() });
    await settle();
    expect(seen).toEqual([]);
  });

  it("shows nothing of it to a look-up the place may not make", async () => {
    const { tools } = spied();
    const turn = await turnOf("alice");
    tools.ahead!(turn);
    await settle();
    const own = await tools.run({ ...turn, signal: AbortSignal.timeout(5_000) }, { name: "my_money", input: { include: ["GROUP_SHARES"] } } as never);
    expect(own).toMatchObject({ ok: false, code: "TOOL_UNKNOWN" });
    // And after the turn has ended, the reading is of no use to anybody.
    await w.pool.query("UPDATE ai_turns SET state = 'STOPPED' WHERE id = $1", [turn.id]);
    const late = await tools.run({ ...turn, signal: AbortSignal.timeout(5_000) }, { name: "group_money", input: money } as never);
    expect(late).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });

  it("changes nothing when it fails: the look-up reads for itself", async () => {
    const { seen, failing, tools } = spied();
    const plain = await turnOf("alice");
    const without = printed(await tools.run({ ...plain, signal: AbortSignal.timeout(5_000) }, { name: "group_money", input: money } as never));
    seen.length = 0;
    const turn = await turnOf("alice");
    failing.add("balances");
    tools.ahead!(turn);
    await settle();
    const got = printed(await tools.run({ ...turn, signal: AbortSignal.timeout(5_000) }, { name: "group_money", input: money } as never));
    expect(got).toEqual(without);
    expect(seen.filter((s) => s.startsWith("balances"))).toHaveLength(2);
  });
});

/** The whole way, with a real server and cage: what a pretend Claude sees of the time taken. */
async function server(tools: ToolPort) {
  const reader = new URL(w.db.url);
  reader.searchParams.set("options", "-c role=sync_ai");
  const assistant = createAssistant({
    settings: {
      databaseUrl: w.db.url.href, readDatabaseUrl: reader.href, claude: createClaude("sk-ant-planted-key-0000", claude.transport),
      cipher: signedBytesCipher(`test:${randomBytes(32).toString("base64")}`)!, cages: 2, owner: `ahead-${randomUUID()}`,
    },
    tools, bundle: files.path("honest"), openCage: async () => cage, report: () => {}, timing: { tickMs: 25, sweepMs: 200, cageRetryMs: 100 },
  });
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  const app = await buildServer({
    publicOrigin: ORIGIN, pool: w.pool, logger: false, ports: w.composed.ports, assistant,
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous },
  });
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  assistant.start();
  return {
    async ask(words = "@sync what do we hold and what are our rules?") {
      // A turn left open by another test would hold this asker's place.
      await w.pool.query("UPDATE ai_turns SET state = 'STOPPED' WHERE state IN ('QUEUED', 'RUNNING')");
      const posted = await fetch(`${base}/v1/groups/${w.both.id}/messages`, {
        method: "POST", body: JSON.stringify({ text: words }),
        headers: { cookie: w.people.alice.cookie, origin: ORIGIN, "idempotency-key": randomUUID(), "content-type": "application/json" },
      });
      const { id } = await posted.json() as { id: string };
      for (let i = 0; i < 600; i++) {
        const { rows } = await w.pool.query<{ state: string; reason: string | null }>("SELECT state, reason FROM ai_turns WHERE question_event = $1", [id]);
        if (rows[0] && !["QUEUED", "RUNNING"].includes(rows[0].state)) return rows[0];
        await new Promise((done) => setTimeout(done, 25));
      }
      throw new Error("no end");
    },
    async close() {
      app.server.closeAllConnections();
      await app.close();
      await assistant.stop();
      await w.pool.query("UPDATE ai_turns SET state = 'STOPPED' WHERE state IN ('QUEUED', 'RUNNING')");
    },
  };
}

/** A pretend Claude that takes `ms` to ask for the money and the rules, then answers at once. */
function slowFirst(ms: number) {
  const at: number[] = [];
  const first: Behaviour = async (response, asked) => {
    at.push(performance.now());
    await new Promise((done) => setTimeout(done, ms));
    await uses(["group_money", money], ["group_rules", { part: "IN_FORCE", rule: "NONE" }])(response, asked);
  };
  const then: Behaviour = (response, asked) => {
    at.push(performance.now());
    return text(JSON.stringify({ outcome: "CANNOT_ANSWER", ask: "NOTHING", blocks: [], unknown: [], buttons: [] }))(response, asked);
  };
  claude.script([first], then);
  return at;
}

describe("the time between the two requests", () => {
  it("is shorter by the reading that ran beside the first", async () => {
    const times: Record<string, number> = {};
    for (const [name, ahead] of [["without", false], ["with", true]] as const) {
      const tools = createTools(w.deps());
      const running = await server(ahead ? tools : { run: tools.run });
      try {
        // Each call of the chain takes as long as a busy public node's.
        w.chainReads.delayMs = 150;
        const at = slowFirst(500);
        expect(await running.ask()).toMatchObject({ state: "DONE" });
        times[name] = Math.round(at[1]! - at[0]!);
      } finally {
        w.chainReads.delayMs = 0;
        await running.close();
      }
    }
    console.log(`read-ahead: ${times.without} ms between the requests without, ${times.with} ms with (the first reply itself takes 500 ms)`);
    expect(times.with!).toBeLessThan(times.without! - 250);
  }, 60_000);

  it("reads nothing for a question the budget refuses", async () => {
    const { seen, tools } = spied();
    const running = await server(tools);
    try {
      await w.pool.query("INSERT INTO ai_calls (group_id, asker, role, state, reserved, spent, sent_bytes) VALUES ($1, $2, 'TALK', 'SETTLED', 1, $3, 1)",
        [w.both.id, w.people.alice.userId, "500000000"]);
      claude.script([]);
      // Words with no ready-made answer of the app's own, which would read for itself.
      expect(await running.ask("@sync hello there")).toEqual({ state: "REFUSED", reason: "BUDGET_PERSON" });
      await settle();
      expect(claude.asked).toHaveLength(0);
      expect(seen).toEqual([]);
    } finally {
      await w.pool.query("DELETE FROM ai_calls");
      await running.close();
    }
  }, 60_000);
});
