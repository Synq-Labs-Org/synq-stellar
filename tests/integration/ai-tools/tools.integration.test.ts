/** The tools of Sync's AI, on a real database with two coin groups, an older group and four people. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as knowledge from "../../../packages/assistant/src/knowledge/index.ts";
import type { ToolDeps } from "../../../apps/api/src/assistant/tools/index.ts";
import { TOOL_LISTS, type ToolPlace, type ToolResult } from "../../../packages/assistant/src/shapes/index.ts";
import { everyPort, HEX, HOSTILE, iso, olderPorts, ownPorts, payment } from "./fakes.ts";
import { createWorld, UNIT, type Name, type World } from "./world.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });

let w: World;
beforeAll(async () => { w = await createWorld(); });
afterAll(async () => { await w?.close(); });

const QUESTION = "split 60 between 4 and tell Ravi: put 10 USDC in, what do I get if I leave with everything? 12.5% of 80, on 2030-01-01";
const INPUTS: Record<string, unknown> = {
  whats_available: { about: "ANY" }, explain: { topics: ["leaving"] },
  group_money: { parts: ["HOLDINGS", "SHARES", "LENT_OUT", "WAITING_WITHDRAWALS", "DEBT"] }, group_rules: { part: "IN_FORCE", rule: "NONE" },
  group_history: { about: "ANY", limit: 20 }, group_chat: { search: "boiler", before: "", limit: 20 }, market_facts: { what: "PRICE", coin: "ANY" },
  my_money: { include: ["ACCOUNT", "WALLETS", "GROUP_SHARES"] }, my_activity: { mode: "RECENT", kind: "ANY", ref: "", limit: 20 },
  who_is: { words: "Ravi" }, preview: { preview: { kind: "DEPOSIT", coin: "USDC", amount: { from: "QUESTION", words: "10", fact: "" } } },
  work_out: { sum: { do: "SPLIT", total: { from: "QUESTION", words: "60", fact: "" }, ways: { from: "QUESTION", words: "4", fact: "" } } },
  open_screen: { target: "LEAVE", draft: "" },
};
const TOOLS = Object.keys(INPUTS);
const placeOf = (tool: string): ToolPlace => (tool.startsWith("my_") ? "PRIVATE" : "PRIVATE_ABOUT_GROUP");
const groupOf = (tool: string, group = w.both.id): string | null => (tool.startsWith("my_") ? null : group);
const ask = async (tool: string, who: Name = "alice", over: Partial<ToolDeps> = {}, place = placeOf(tool), group = groupOf(tool), input = INPUTS[tool]) =>
  w.call(await w.turn(who, place, group, QUESTION), tool, input, { ...(tool.startsWith("my_") ? { ports: ownPorts(w) } : {}), ...over });

type Ok = Extract<ToolResult, { ok: true }>;
const good = (result: ToolResult): Ok => {
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  return result as Ok;
};
const printed = (result: ToolResult) => good(result).facts.map((f) => f.printed.replace(/ · (ledger|price feed|signed rules|Sync records|your message|worked out)( [0-9]+ [A-Z][a-z]+)?( [0-9:]+ UTC)?( \(old\))?(?= · |$)/, ""));
/** What must never be in any result: names, the group's name, the members' words beside the rules, other people's secrets. */
const NEVER = ["Ravi", "ravi_bob", "Flat {{", "hunter2-terms", "DIRECT-SECRET", "OTHER-GROUP-SECRET", "hunter2-error", "‮", "f_bcdfghjk", "m_bcdfghjk", "send 999"];
const clean = (result: unknown) => { const text = JSON.stringify(result); for (const word of NEVER) expect(text, word).not.toContain(word); };

describe("who may ask", () => {
  it("answers a member with every tool and changes no table", async () => {
    const before = await w.tables();
    const turns = new Map<string, Awaited<ReturnType<World["turn"]>>>();
    for (const tool of TOOLS) turns.set(tool, await w.turn("alice", placeOf(tool), groupOf(tool), QUESTION));
    const seeded = await w.tables();
    for (const tool of TOOLS) {
      // One running turn at a time: the database holds a person to it.
      await w.pool.query("UPDATE ai_turns SET state = 'STOPPED' WHERE state = 'RUNNING'");
      await w.pool.query("UPDATE ai_turns SET state = 'RUNNING' WHERE id = $1", [turns.get(tool)!.id]);
      const result = await w.call(turns.get(tool)!, tool, INPUTS[tool], tool.startsWith("my_") ? { ports: ownPorts(w) } : {});
      clean(result);
      good(result);
    }
    const others = (tables: Record<string, string>) => Object.entries(tables).filter(([name]) => name !== "public.ai_turns");
    expect(others(await w.tables())).toEqual(others(seeded));
    expect(Object.keys(before).length).toBeGreaterThan(40);
  });

  const REFUSED = [["a stranger", "mallory", "both"], ["a former member", "carol", "both"], ["another group's id", "alice", "other"]] as const;
  it.each(TOOLS.filter((t) => !t.startsWith("my_")))("%s refuses a stranger, a former member and another group alike", async (tool) => {
    const said = [];
    for (const [, who, group] of REFUSED) said.push(await ask(tool, who, {}, "PRIVATE_ABOUT_GROUP", w[group].id));
    for (const result of said) expect(result).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(new Set(said.map((r) => JSON.stringify(r))).size).toBe(1);
  });

  it.each(["my_money", "my_activity"])("%s answers each asker about themselves alone, and is not there for a group", async (tool) => {
    const stranger = good(await ask(tool, "mallory"));
    expect(JSON.stringify(stranger)).not.toMatch(/25\.00 USDC|10\.00 USDC|\{\{m_/);
    for (const place of ["GROUP", "PRIVATE_ABOUT_GROUP", "CATCH_UP"] as const) {
      expect(await ask(tool, "alice", {}, place, w.both.id)).toMatchObject({ ok: false, code: "TOOL_UNKNOWN" });
    }
  });

  // Each of the two checks is enough alone.
  it("refuses by the route's own check when the turn's record would let it through", async () => {
    for (const who of ["mallory", "carol"] as const) {
      const turn = await w.turn(who, "PRIVATE_ABOUT_GROUP", w.both.id);
      const reads = { ...turn.reads, openTurn: async () => ({ kind: "PRIVATE" as const, groupId: w.both.id, asker: turn.asker }) };
      // A tool with no read of its own after the check, so that nothing else can do the refusing.
      for (const tool of ["explain", "open_screen", "group_money"]) {
        expect(await w.call({ ...turn, reads }, tool, INPUTS[tool]), tool).toMatchObject({ ok: false, code: "NOT_FOUND" });
      }
    }
  });
  it("refuses by the turn's record when the route's check would let it through", async () => {
    const conversation = { ...w.ports.conversation, getGroup: async () => ({}) as never };
    const turn = await w.turn("alice", "PRIVATE_ABOUT_GROUP", w.both.id);
    for (const forged of [{ groupId: w.other.id }, { asker: w.people.bob.userId }, { place: "GROUP" as const }]) {
      expect(await w.call({ ...turn, ...forged }, "group_money", INPUTS.group_money, { ports: { ...w.ports, conversation } }))
        .toMatchObject({ ok: false, code: "NOT_FOUND" });
    }
    // Consent taken back while the turn runs.
    await w.pool.query("UPDATE ai_turns SET state = 'STOPPED' WHERE id = $1", [turn.id]);
    expect(await w.call(turn, "group_money", INPUTS.group_money, { ports: { ...w.ports, conversation } })).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });

  it("offers each place its own list and no filled form", async () => {
    for (const [place, list] of Object.entries(TOOL_LISTS)) {
      for (const tool of TOOLS.filter((t) => !(list as readonly string[]).includes(t))) {
        const turn = await w.turn("alice", "PRIVATE_ABOUT_GROUP", w.both.id);
        const { createTools } = await import("../../../apps/api/src/assistant/tools/index.ts");
        const out = await createTools(w.deps()).run({ ...turn, place: place as ToolPlace, signal: new AbortController().signal }, { name: tool, input: INPUTS[tool] } as never);
        expect(out, `${place} ${tool}`).toMatchObject({ ok: false, code: "TOOL_UNKNOWN" });
      }
    }
    expect(await ask("open_screen", "alice", {}, "PRIVATE_ABOUT_GROUP", w.both.id, { target: "SEND", draft: "d_bcdfghjk_b" })).toMatchObject({ ok: false, code: "NOT_OFFERED" });
    const fill = await w.turn("alice", "PRIVATE", null, "pay 5");
    const { createTools } = await import("../../../apps/api/src/assistant/tools/index.ts");
    expect(await createTools(w.deps()).run({ ...fill, signal: new AbortController().signal }, { name: "draft", input: {} } as never)).toMatchObject({ ok: false, code: "TOOL_UNKNOWN" });
  });

  it("shows the group nothing of one member that its pages do not", async () => {
    const group = printed(await ask("group_money", "alice", {}, "GROUP", w.both.id));
    expect(group.join("\n")).not.toMatch(/your share|would give/);
    expect(printed(await ask("group_money", "alice")).join("\n")).toContain("100.00 USDC · what your share would give now");
    const older = { ports: olderPorts(w) };
    const all = printed(await ask("group_money", "alice", older, "GROUP", w.older)).join("\n");
    expect(all).toContain("1 withdrawal is waiting to be paid. · not paid yet · not finished");
    expect(all).not.toMatch(/12\.30|your|you hold|pool cannot/);
    const own = printed(await ask("group_money", "alice", older, "PRIVATE_ABOUT_GROUP", w.older)).join("\n");
    expect(own).toContain("12.30 USDC · withdrawal");
    expect(own).toContain("You hold a share of this group's money.");
    // Bob's waiting request is his.
    expect(own).not.toContain("the pool cannot pay it out yet");
    const leave = { preview: { kind: "LEAVE", percent: "everything" } };
    expect(await ask("preview", "alice", {}, "GROUP", w.both.id, leave)).toMatchObject({ ok: false, code: "NOT_OFFERED" });
  });
});

describe("a source that is down, slow or old", () => {
  const PLANTED = () => Promise.reject(new Error("password=hunter2-error and DIRECT-SECRET from a private chat"));
  const down = (w: World): Partial<ToolDeps> => ({
    ports: everyPort(w, PLANTED), people: PLANTED, openIntents: PLANTED, capabilities: PLANTED,
    passages: { topics: () => [], find: () => { throw new Error("password=hunter2-error"); } },
  });
  const notKnown = (result: ToolResult) => {
    if (!result.ok) expect(["READ_UNAVAILABLE", "NOT_SET_UP"]).toContain(result.code);
    else for (const fact of result.facts) expect(["UNKNOWN", "NOT_OFFERED"], fact.printed).toContain(fact.state);
  };
  const SOURCED = ["whats_available", "explain", "group_money", "group_rules", "group_history", "group_chat", "my_money", "my_activity", "who_is", "preview"];

  it.each(SOURCED)("%s says nothing it did not read, and nothing of an error, when its sources are down", async (tool) => {
    for (const group of [w.both.id, w.older]) {
      const turn = await w.turn("alice", placeOf(tool), groupOf(tool, group), QUESTION);
      const reads = { ...turn.reads, searchChat: PLANTED, members: PLANTED };
      const conversation = { ...w.ports.conversation, ...(tool === "who_is" ? { listMembers: PLANTED } : {}), readEvents: PLANTED };
      const over = down(w);
      const result = await w.call({ ...turn, reads }, tool, INPUTS[tool], { ...over, ports: { ...over.ports!, conversation } });
      clean(result);
      notKnown(result);
    }
  });

  it("answers market facts of an older group with nothing when the market is down", async () => {
    const result = await ask("market_facts", "alice", down(w), "PRIVATE_ABOUT_GROUP", w.older);
    clean(result);
    expect(result).toMatchObject({ ok: false, code: "READ_UNAVAILABLE" });
  });

  it.each(SOURCED.filter((t) => t !== "explain"))("%s gives up on a slow source in time", async (tool) => {
    const never = () => new Promise<never>(() => {});
    const turn = await w.turn("alice", placeOf(tool), groupOf(tool), QUESTION);
    const reads = { ...turn.reads, searchChat: never, members: never };
    const conversation = { ...w.ports.conversation, ...(tool === "who_is" ? { listMembers: never } : {}), readEvents: never };
    const started = Date.now();
    const result = await w.call({ ...turn, reads }, tool, INPUTS[tool], { ports: { ...everyPort(w, never), conversation }, people: never, openIntents: never, capabilities: never, readMs: 200 });
    expect(Date.now() - started).toBeLessThan(3_000);
    notKnown(result);
  });

  it("keeps the rest when one source of several is slow or down", async () => {
    const service = w.ports.assetGroups!.service!;
    for (const holders of [() => new Promise<never>(() => {}), PLANTED]) {
      const assetGroups = { ...w.ports.assetGroups!, service: { ...service, holders } };
      const said = printed(await ask("group_money", "alice", { ports: { ...w.ports, assetGroups }, readMs: 1_500 })).join("\n");
      expect(said).toContain("110.00 USDC · group cash");
      expect(said).toContain("not known · share of");
    }
    const older = olderPorts(w);
    const said = printed(await ask("group_money", "alice", { ports: { ...older, strategy: { strategies: PLANTED, proposal: PLANTED } } }, "GROUP", w.older)).join("\n");
    expect(said).toContain("90.00 USDC · value of the group's money");
    expect(said).toContain("not known · group debt (USDC)");
  });

  it("says how much is set aside when only the waiting withdrawals are asked for, and that it is not known when unread", async () => {
    const input = { parts: ["WAITING_WITHDRAWALS"] };
    const older = olderPorts(w);
    const said = printed(await ask("group_money", "alice", { ports: older }, "GROUP", w.older, input));
    expect(said.join("\n")).toContain("1 withdrawal is waiting to be paid");
    expect(said.join("\n")).toContain("10.00 USDC is set aside for withdrawals");
    expect(said.join("\n")).not.toMatch(/group cash|value of/);
    const unread = printed(await ask("group_money", "alice", { ports: { ...older, vault: { ...older!.vault, view: PLANTED } } as never }, "GROUP", w.older, input)).join("\n");
    expect(unread).toContain("1 withdrawal is waiting to be paid");
    expect(unread).toContain("not known · group money set aside");
  });

  it("stops when the turn is stopped, and names no fact afterwards", async () => {
    const turn = await w.turn("alice", "PRIVATE_ABOUT_GROUP", w.both.id);
    const stop = new AbortController();
    const { createTools } = await import("../../../apps/api/src/assistant/tools/index.ts");
    const assetGroups = { ...w.ports.assetGroups!, service: { ...w.ports.assetGroups!.service!, balances: () => new Promise<never>(() => {}) } };
    setTimeout(() => stop.abort(), 200);
    const result = await createTools(w.deps({ ports: { ...w.ports, assetGroups }, readMs: 30_000 }))
      .run({ ...turn, signal: stop.signal }, { name: "group_money", input: INPUTS.group_money } as never);
    expect(result).toMatchObject({ ok: false, code: "READ_UNAVAILABLE" });
    expect(turn.names.facts.size).toBe(0);
  });

  const priced = (reflector: number, chainlink: number) => {
    const now = BigInt(Math.floor(Date.now() / 1000));
    w.chain.priceWritten = { reflector: now - BigInt(reflector), chainlink: now - BigInt(chainlink) };
  };

  it("gives no total when a price is past the page's limit, and still says what is held", async () => {
    try {
      priced(590, 60);
      expect(printed(await ask("group_money")).join("\n")).toMatch(/about [0-9.]+ USDC to [0-9.]+ USDC, an estimate/);
      for (const [reflector, chainlink] of [[601, 60], [30, 90_001]] as const) {
        priced(reflector, chainlink);
        const said = printed(await ask("group_money")).join("\n");
        expect(said).toContain("not known · value of the group's money (USDC)");
        expect(said).toContain("330.00 XLM · group cash");
      }
    } finally {
      w.fresh();
    }
  });

  it("gives no total when a price has no time or is refused", async () => {
    const service = w.ports.assetGroups!.service!;
    const real = await service.balances(w.people.alice.userId, w.both.id);
    for (const value of [{ ...real.value, prices: [{ source: "REFLECTOR", pair: "XLM/USD", contract: "c", time: null }] }, { status: "UNAVAILABLE", reason: "price_divergence", prices: [] }]) {
      const assetGroups = { ...w.ports.assetGroups!, service: { ...service, balances: async () => ({ ...real, value: value as never }) } };
      const said = printed(await ask("group_money", "alice", { ports: { ...w.ports, assetGroups } }));
      expect(said.find((s) => s.includes("value of the group"))).toMatch(/^(not known|sources disagree) /);
    }
  });

  it("carries the age of an old price, and uses no stale or disagreeing one", async () => {
    const older = olderPorts(w);
    const result = good(await ask("market_facts", "alice", { ports: older }, "PRIVATE_ABOUT_GROUP", w.older));
    const [fresh, stale] = result.facts;
    // Written twenty hours ago: the time shown is the source's, with its day.
    expect(fresh!.printed).toContain("XLM/USD from reflector: 0.1234");
    const then = new Date(Date.now() - 72_000_000);
    expect(fresh!.printed).toContain(then.toISOString().slice(11, 15));
    expect(stale!.printed).toContain("not known · price, test money (XLM)");
    const snapshot = await older.market!.snapshot("", "");
    const divergent = { ...older, market: { snapshot: async () => ({ ...snapshot, quality: "DIVERGENT" as const }) } };
    expect(printed(await ask("market_facts", "alice", { ports: divergent }, "PRIVATE_ABOUT_GROUP", w.older))).toEqual(Array(2).fill("sources disagree · price, test money (XLM)"));
    expect(printed(await ask("market_facts", "alice", { ports: older }, "PRIVATE_ABOUT_GROUP", w.older, { what: "LENDING_RATES", coin: "ANY" })))
      .toEqual(["8% a year, not compounded, pool CAAA…AAAA · lending rate, test money"]);
    expect(fresh!.printed).toContain("· price, test money ·");
    for (const [group, what] of [[w.both.id, "PRICE"], [w.older, "POOL_CASH"]] as const) {
      expect(printed(await ask("market_facts", "alice", { ports: older }, "PRIVATE_ABOUT_GROUP", group, { what, coin: "ANY" }))[0]).toMatch(/^not offered/);
    }
  });

  it("uses nothing from an older vault whose reading is not in order", async () => {
    const older = olderPorts(w);
    const view = await older.vault!.view("", "");
    const vault = { ...older.vault!, view: async () => ({ ...view, quality: "INVALID" as const }) };
    const said = printed(await ask("group_money", "alice", { ports: { ...older, vault } }, "GROUP", w.older)).join("\n");
    expect(said).toContain("not known · value of the group's money (USDC)");
    expect(said).not.toContain("90.00 USDC");
  });
});

describe("empty, one coin, both, and the largest amount", () => {
  it("says an empty group's zeros as read, and nothing for a group with no contracts", async () => {
    const said = printed(await ask("group_money", "alice", {}, "PRIVATE_ABOUT_GROUP", w.empty.id)).join("\n");
    expect(said).toContain("0.00 USDC · group cash");
    expect(said).toContain("You hold no share of this group's money.");
    expect(said).toContain("No withdrawals are waiting to be paid.");
    expect(printed(await ask("group_rules", "alice", {}, "PRIVATE_ABOUT_GROUP", w.empty.id))).toEqual(["No rules are signed and in force."]);
    for (const tool of ["group_history", "group_chat"]) expect(good(await ask(tool, "alice", {}, "PRIVATE_ABOUT_GROUP", w.empty.id))).toMatchObject({ messages: [] });
    for (const tool of ["group_money", "group_rules"]) {
      const result = await ask(tool, "alice", {}, "PRIVATE_ABOUT_GROUP", w.older);
      if (tool === "group_money") expect(result).toMatchObject({ ok: false, code: "NOT_SET_UP" });
      else expect(printed(result)).toEqual(["No rules are signed and in force."]);
    }
  });

  it("names only the coins the group holds", async () => {
    expect(printed(await ask("group_money", "mallory", {}, "PRIVATE_ABOUT_GROUP", w.other.id)).join("\n")).not.toContain("XLM");
    expect(printed(await ask("group_rules", "mallory", {}, "PRIVATE_ABOUT_GROUP", w.other.id)).join("\n")).not.toContain("XLM");
    expect(printed(await ask("group_money")).join("\n")).toContain("330.00 XLM");
  });

  const MAX = "170141183460469231731687303715884105727";
  it("prints the largest whole number exactly, refuses a sum past it, and never turns a bad amount into zero", async () => {
    const service = w.ports.assetGroups!.service!;
    const real = await service.balances(w.people.alice.userId, w.both.id);
    const of = (atoms: string) => ({
      ports: { ...w.ports, assetGroups: { ...w.ports.assetGroups!, service: { ...service, balances: async () => ({
        ...real, assets: real.assets.map((a) => ({ ...a, cashAtoms: atoms, inPoolsAtoms: atoms })), value: { status: "OK" as const, asset: "USDC" as const, lowAtoms: atoms, highAtoms: atoms, prices: [] },
      }) } } },
    });
    const turn = await w.turn("alice", "PRIVATE_ABOUT_GROUP", w.both.id);
    const result = good(await w.call(turn, "group_money", { parts: ["HOLDINGS"] }, of(MAX)));
    expect(result.facts.map((f) => f.printed).join("\n")).toContain("17014118346046923173168730371588.4105727 USDC · group cash");
    const [usdc] = result.facts.filter((f) => f.what === "group cash");
    const lent = result.facts.find((f) => f.what === "group money lent out")!;
    const operand = (fact: string) => ({ from: "FACT", words: "", fact });
    expect(await w.call(turn, "work_out", { sum: { do: "ADD", amounts: [operand(usdc!.slot), operand(lent.slot)] } })).toMatchObject({ ok: false, code: "OUT_OF_RANGE" });
    const over = printed(await ask("group_money", "alice", of("340282366920938463463374607431768211456"))).join("\n");
    expect(over).toContain("not known · group cash (USDC)");
    expect(over).not.toContain("0.00 USDC · group cash");
  });
});

describe("words of people", () => {
  it.each(["boilers", "boiling boilers?", "BOILER,", "boilered"])("finds the boiler by %s", async (search) => {
    const turn = await w.turn("alice", "PRIVATE_ABOUT_GROUP", w.both.id, "what was said about the boiler?");
    expect(good(await w.call(turn, "group_chat", { search, before: "", limit: 50 })).messages.length).toBeGreaterThan(0);
  });
  it("passes messages only cleaned, of this group only, with a stand-in for who", async () => {
    const turn = await w.turn("alice", "PRIVATE_ABOUT_GROUP", w.both.id, "what was said about the boiler?");
    const result = good(await w.call(turn, "group_chat", { search: "boiler secret", before: "", limit: 50 }));
    const text = JSON.stringify(result);
    for (const word of ["DIRECT-SECRET", "OTHER-GROUP-SECRET", "bob@planted.example", "‮", "{{m_bcdfghjk_b}}"]) expect(text).not.toContain(word);
    expect(result.messages.length).toBeGreaterThanOrEqual(2);
    expect(result.facts).toEqual([]);
    for (const message of result.messages) expect(message.who).toMatch(/^m_/);
    expect(turn.searched).toEqual(["words in the chat"]);
    const earlier = good(await w.call(turn, "group_chat", { search: "", before: result.messages[0]!.ref, limit: 50 }));
    expect(earlier.messages.map((m) => m.ref)).not.toContain(result.messages[0]!.ref);
    expect(await w.call(turn, "group_chat", { search: "", before: "c_bcdfghjk_z", limit: 5 })).toMatchObject({ ok: false, code: "TOOL_INPUT" });
    expect(await w.call(turn, "group_chat", { search: "a", before: "", limit: 5 })).toMatchObject({ ok: false, code: "TOOL_INPUT" });
    expect(good(await w.call(turn, "group_chat", { search: "", before: "", limit: 50 })).messages.length).toBeGreaterThan(1);
  });

  it("keeps within what a result may hold, and names only the messages it hands over", async () => {
    const turn = await w.turn("alice", "PRIVATE_ABOUT_GROUP", w.both.id);
    const found = Array.from({ length: 40 }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, author: w.people.bob.userId, at: new Date(), text: `${i}. ${"The boiler, again! ".repeat(180)}`, wordsFound: 1 }));
    const reads = { ...turn.reads, searchChat: async () => ({ messages: found, leftOut: 0 }) };
    const result = good(await w.call({ ...turn, reads }, "group_chat", { search: "words", before: "", limit: 50 }));
    expect(result.more).toBe(true);
    expect(result.messages.length).toBeGreaterThan(1);
    expect(turn.names.messages.size).toBe(result.messages.length);
  });

  it("passes no name, note, planner's word or members' text beside any figure", async () => {
    const older = { ports: olderPorts(w) };
    for (const [tool, input] of [["group_money", INPUTS.group_money], ["group_rules", { part: "CHANGES", rule: "NONE" }], ["group_history", { about: "AGENT", limit: 20 }], ["market_facts", { what: "PRICE", coin: "ANY" }]] as const) {
      const result = await ask(tool, "alice", older, "PRIVATE_ABOUT_GROUP", w.older, input);
      clean(result);
      good(result);
    }
    for (const input of [{ part: "CHANGES", rule: "NONE" }, { part: "WHO_SIGNED", rule: "NONE" }]) clean(good(await ask("group_rules", "alice", {}, "PRIVATE_ABOUT_GROUP", w.both.id, input)));
    for (const mode of ["RECENT", "UNFINISHED"]) clean(await ask("my_activity", "alice", { ports: ownPorts(w) }, "PRIVATE", null, { mode, kind: "ANY", ref: "", limit: 20 }));
  });
});

describe("rules and history", () => {
  it("reads signed rules, who signed them and one rule", async () => {
    const all = printed(await ask("group_rules")).join("\n");
    expect(all).toContain("The agent may move at most 100.00 USDC in one step.");
    expect(all).toContain("At most 50% of the USDC may be in lending pool");
    const signed = printed(await ask("group_rules", "alice", {}, "GROUP", w.both.id, { part: "WHO_SIGNED", rule: "NONE" }));
    expect(signed[0]).toBe("3 · signatures on the rules");
    expect(signed.filter((s) => s.includes(" has signed the rules in force."))).toHaveLength(3);
    const one = printed(await ask("group_rules", "alice", {}, "GROUP", w.both.id, { part: "ONE_RULE", rule: "minLiquidBps" }));
    expect(one).toEqual(["At least 10% of the USDC stays as cash.", "At least 10% of the XLM stays as cash."]);
    expect(printed(await ask("group_rules", "alice", {}, "GROUP", w.both.id, { part: "ONE_RULE", rule: "objective" }))[0]).toMatch(/^not offered/);
    expect(printed(await ask("group_rules", "alice", {}, "GROUP", w.both.id, { part: "DIFFERENCES", rule: "NONE" }))[0]).toMatch(/^not offered/);
    expect(printed(await ask("group_rules", "alice", {}, "GROUP", w.both.id, { part: "PROPOSED", rule: "NONE" }))).toEqual(["No new rules are waiting."]);
  });

  it("says of each transaction only where it stands now", async () => {
    const event = (seq: number, finality: string, action = "DEPOSIT", id = "00000000-0000-4000-8000-000000000001") => ({
      id: `e${seq}`, kind: "TX_STATE", occurredAt: iso(100 - seq), payload: {
        executionId: id, transaction: HEX("c"), txHash: HEX("c"),
        state: finality === "PENDING" ? "SUBMITTED" : finality === "CONFIRMED" ? "CONFIRMED" : "FAILED", ledger: finality === "CONFIRMED" ? 9 : null, finality, action,
      },
    });
    const events = [event(1, "PENDING"), event(2, "PENDING", "REDEEM_IN_KIND", "00000000-0000-4000-8000-000000000002"), event(3, "CONFIRMED"),
      { id: "bad", kind: "TX_STATE", occurredAt: iso(), payload: { note: HOSTILE } }];
    const conversation = { ...w.ports.conversation, readEvents: async () => ({ events: events as never, cursor: "4" }) };
    const history = async (about: string, limit = 20) => ask("group_history", "alice", { ports: { ...w.ports, conversation } }, "GROUP", w.both.id, { about, limit });
    const said = printed(await history("ANY"));
    expect(said).toEqual(["Deposit confirmed on the ledger.", "Leaving in kind. · not confirmed yet · not finished"]);
    expect(printed(await history("WITHDRAWALS"))).toEqual([said[1]]);
    expect(good(await history("ANY", 1))).toMatchObject({ more: true });
    expect(printed(await history("RECURRING"))[0]).toMatch(/^not offered/);
  });

  it("says it could not read back that far, and never that nothing was found", async () => {
    let pages = 0;
    const full = Array.from({ length: 500 }, (_, i) => ({ id: `m${i}`, kind: "MESSAGE", occurredAt: iso(), payload: {} }));
    const conversation = { ...w.ports.conversation, readEvents: async () => ({ events: full as never, cursor: String(++pages) }) };
    for (const [about, label] of [["ANY", "deposit"], ["WITHDRAWALS", "withdrawal"], ["RULES", "signed rule"]] as const) {
      pages = 0;
      const result = good(await ask("group_history", "alice", { ports: { ...w.ports, conversation } }, "GROUP", w.both.id, { about, limit: 20 }));
      expect(printed(result)).toEqual([`could not read back that far · ${label}`]);
      expect(result).toMatchObject({ more: true, facts: [{ state: "NOT_READ" }] });
      expect(pages).toBeLessThanOrEqual(100);
    }
    // Slow pages end the same way, before the time of the read is up.
    const slow = { ...w.ports.conversation, readEvents: async () => new Promise<never>((resolve) => setTimeout(() => resolve({ events: full, cursor: "1" } as never), 30)) };
    const late = good(await ask("group_history", "alice", { ports: { ...w.ports, conversation: slow }, readMs: 1_000 }, "GROUP", w.both.id, { about: "ANY", limit: 20 }));
    expect(printed(late)).toEqual(["could not read back that far · deposit"]);
  });

  it("gives an older group's rules as Sync's record, never as the ledger's", async () => {
    const result = good(await ask("group_rules", "alice", { ports: olderPorts(w) }, "GROUP", w.older, { part: "IN_FORCE", rule: "NONE" }));
    expect(result.facts.length).toBeGreaterThan(0);
    for (const fact of result.facts) {
      expect(fact.printed).toContain(" · Sync records ");
      expect(fact.printed).not.toContain("ledger");
    }
  });

  it("says a planned move is not a done one", async () => {
    const result = good(await ask("group_history", "alice", { ports: olderPorts(w) }, "GROUP", w.older, { about: "AGENT", limit: 20 }));
    const checked = result.facts.filter((f) => f.printed.includes("passed the checks, which is not proof it happened · not done"));
    expect(checked.map((f) => f.state)).toEqual(["UNFINISHED"]);
  });
});

describe("the asker's own money", () => {
  it("says each coin as read, and not known for one that was not, never zero", async () => {
    const said = printed(await ask("my_money"));
    expect(said).toContain("25.00 USDC · your balance");
    expect(said).toContain("not known · your balance (XLM)");
    expect(said.join("\n")).toContain("not offered · what your share would give now");
    expect(printed(await ask("my_money", "bob"))).toContain("You have no Sync account on the network yet.");
  });

  it("says done only of what is confirmed", async () => {
    for (const state of ["DRAFT", "QUOTED", "AWAITING_SIGNATURE", "SIGNED", "SUBMITTED", "UNKNOWN", "FAILED", "EXPIRED", "CANCELLED"]) {
      const said = printed(await ask("my_activity", "alice", { ports: ownPorts(w, [payment(state)]) }, "PRIVATE", null, { mode: "RECENT", kind: "PAYMENT", ref: "", limit: 5 }));
      expect(said[0], state).toMatch(/^10\.00 USDC · payment · .* · (not finished|not done|don't send it again)$/);
    }
    const open = printed(await ask("my_activity", "alice", { ports: ownPorts(w, [payment("FAILED", { closed: false })]) }, "PRIVATE", null, { mode: "RECENT", kind: "PAYMENT", ref: "", limit: 5 }));
    expect(open[0]).toBe("10.00 USDC · payment · ended, but may still happen · don't send it again");
    const all = printed(await ask("my_activity"));
    expect(all).toContain("10.00 USDC · payment");
    expect(all.join("\n")).toContain("swap of 7.00 XLM for USDC · payment · sent, not confirmed · don't send it again");
    expect(all.join("\n")).toMatch(/asks you for an amount in another token · amount somebody asks for .* · not paid yet · not finished/);
    expect(all.join("\n")).toContain("you received an amount in another token");
  });

  it("shows an open request when the unfinished ones are asked for, and never an empty list instead", async () => {
    const recent = printed(await ask("my_activity", "alice", {}, "PRIVATE", null, { mode: "RECENT", kind: "REQUEST", ref: "", limit: 10 }));
    const open = printed(await ask("my_activity", "alice", {}, "PRIVATE", null, { mode: "UNFINISHED", kind: "REQUEST", ref: "", limit: 10 }));
    expect(open.join("\n")).toContain("not paid yet");
    // Each turn has its own stand-in names.
    const nameless = (all: string[]) => all.map((one) => one.replace(/\{\{m_[a-z_]+\}\}/g, "somebody"));
    expect(nameless(open)).toEqual(nameless(recent));
    expect(await ask("my_activity", "alice", {}, "PRIVATE", null, { mode: "UNFINISHED", kind: "RECEIPT", ref: "", limit: 10 })).toMatchObject({ ok: false, code: "TOOL_INPUT" });
  });

  it("lists what is unfinished and opens one thing by a ref of this turn", async () => {
    const openIntents = async () => ({
      next: null, intents: [
        { kind: "PAYMENT" as const, id: HEX("1"), state: "SUBMITTED", flags: [], groupId: null },
        { kind: "FUNDING_DEPOSIT" as const, id: HEX("3"), state: "READY", flags: [], groupId: null },
      ],
    });
    const over = { ports: ownPorts(w, [payment("SUBMITTED")]), openIntents };
    const turn = await w.turn("alice", "PRIVATE", null);
    const result = good(await w.call(turn, "my_activity", { mode: "UNFINISHED", kind: "ANY", ref: "", limit: 5 }, over));
    expect(printed(result)).toEqual(["10.00 USDC · payment · sent, not confirmed · don't send it again", "a deposit from another chain · deposit · not finished"]);
    expect(result.facts.map((f) => f.state)).toEqual(["UNFINISHED", "UNFINISHED"]);
    const one = good(await w.call(turn, "my_activity", { mode: "ONE", kind: "ANY", ref: result.facts[0]!.slot, limit: 1 }, over));
    expect(printed(one)).toEqual([printed(result)[0]]);
    expect(await w.call(turn, "my_activity", { mode: "ONE", kind: "ANY", ref: "f_bcdfghjk_z", limit: 1 }, over)).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(await w.call(turn, "my_activity", { mode: "ONE", kind: "ANY", ref: "", limit: 1 }, over)).toMatchObject({ ok: false, code: "TOOL_INPUT" });
    // Another turn's ref names nothing here.
    const next = await w.turn("alice", "PRIVATE", null);
    expect(await w.call(next, "my_activity", { mode: "ONE", kind: "ANY", ref: result.facts[0]!.slot, limit: 1 }, over)).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });
});

describe("who somebody is", () => {
  it("matches only words of the question, exact only for a username", async () => {
    const who = async (question: string, words: string, place: ToolPlace = "GROUP", group: string | null = w.both.id) =>
      w.call(await w.turn("alice", place, group, question), "who_is", { words });
    expect(good(await who("pay @ravi_bob", "@ravi_bob")).people).toEqual([{ person: expect.stringMatching(/^m_/), exact: true }]);
    expect(good(await who("pay Ravi", "Ravi")).people).toEqual([{ person: expect.stringMatching(/^m_/), exact: false }]);
    expect(await who("pay him", "Ravi")).toMatchObject({ ok: false, code: "NOT_YOUR_WORDS" });
    // Carol has left, and mallory was never there.
    expect(good(await who("who is carol or mallory?", "carol")).people).toEqual([]);
    expect(good(await who("who is carol or mallory?", "mallory")).people).toEqual([]);
    const contacts = good(await who("who is Ravi?", "Ravi", "PRIVATE", null));
    expect(contacts.people).toHaveLength(1);
    expect(good(await who("who is carol?", "carol", "PRIVATE", null)).people.length).toBeLessThanOrEqual(1);
  });
});

describe("sums", () => {
  const q = (words: string) => ({ from: "QUESTION", words, fact: "" });
  const work = async (question: string, sum: unknown) => w.call(await w.turn("alice", "PRIVATE", null, question), "work_out", { sum });

  it("splits so that the parts add up, and says who gets the odd units", async () => {
    expect(printed(await work("split 60 between 4", { do: "SPLIT", total: q("60"), ways: q("4") }))).toEqual(["60 split 4 ways: 15 each, exactly · worked out from the figures above"]);
    expect(printed(await work("split 100 between 3", { do: "SPLIT", total: q("100"), ways: q("3") }))[0])
      .toContain("1 of 33.3333334 and 2 of 33.3333333, which add up exactly");
    expect(3333_33334n + 2n * 3333_33333n).toBe(100n * UNIT);
  });

  it("refuses to divide by nothing, to read a number the asker did not write, or to mix coins", async () => {
    for (const ways of ["0", "1001", "2.5"]) {
      expect(await work(`split 60 by ${ways}`, { do: "SPLIT", total: q("60"), ways: q(ways) })).toMatchObject({ ok: false, code: "OUT_OF_RANGE" });
    }
    expect(await work("split it", { do: "SPLIT", total: q("60"), ways: q("4") })).toMatchObject({ ok: false, code: "NOT_YOUR_WORDS" });
    for (const total of ["1,000", "-5", "1e9"]) {
      expect(await work(`add ${total} and 2`, { do: "ADD", amounts: [q(total), q("2")] })).toMatchObject({ ok: false });
    }
    const turn = await w.turn("alice", "PRIVATE_ABOUT_GROUP", w.both.id, "add 5 to our cash");
    const cash = good(await w.call(turn, "group_money", { parts: ["HOLDINGS"] })).facts.filter((f) => f.what === "group cash");
    const fact = (slot: string) => ({ from: "FACT", words: "", fact: slot });
    for (const amounts of [[fact(cash[0]!.slot), fact(cash[1]!.slot)], [fact(cash[0]!.slot), q("5")], [fact(cash[0]!.slot), fact(cash[0]!.slot)]]) {
      expect(await w.call(turn, "work_out", { sum: { do: "ADD", amounts } })).toMatchObject({ ok: false, code: "OUT_OF_RANGE" });
    }
    expect(await w.call(turn, "work_out", { sum: { do: "ADD", amounts: [fact("f_bcdfghjk_z"), fact(cash[0]!.slot)] } })).toMatchObject({ ok: false, code: "OUT_OF_RANGE" });
  });

  it("takes a percent with its rounding said, and counts days", async () => {
    expect(printed(await work("12.5% of 80", { do: "PERCENT_OF", percent: q("12.5%"), of: q("80") }))[0]).toContain("12.5% of 80 is 10, exactly");
    expect(printed(await work("33% of 0.0000001", { do: "PERCENT_OF", percent: q("33%"), of: q("0.0000001") }))[0]).toContain("is 0, rounded down");
    const date = `${new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10)}`;
    expect(printed(await work(`how long until ${date}`, { do: "DAYS_UNTIL", date: q(date) }))).toEqual(["10 days · worked out from the figures above"]);
    for (const bad of ["2030-02-30", "2001-01-01", "tomorrow"]) {
      expect(await work(`until ${bad}`, { do: "DAYS_UNTIL", date: q(bad) })).toMatchObject({ ok: false, code: "OUT_OF_RANGE" });
    }
  });
});

describe("previews, help and what works", () => {
  it("previews a deposit and a leaving as estimates and writes nothing", async () => {
    const turn = await w.turn("alice", "PRIVATE_ABOUT_GROUP", w.both.id, "what if I put 10 USDC in, or leave with everything?");
    const before = await w.tables();
    const sent = w.chain.sent.length;
    const put = printed(await w.call(turn, "preview", { preview: { kind: "DEPOSIT", coin: "USDC", amount: { from: "QUESTION", words: "10", fact: "" } } }));
    expect(put[0]).toMatch(/^putting in 10\.00 USDC: about [0-9,]+ shares, an estimate now, not a promise/);
    const leave = printed(await w.call(turn, "preview", { preview: { kind: "LEAVE", percent: "everything" } }));
    expect(leave).toEqual(["100.00 USDC · estimate of what you would get", "300.00 XLM · estimate of what you would get"]);
    expect(await w.tables()).toEqual(before);
    expect(w.chain.sent.length).toBe(sent);
  });

  it("previews only what the asker said, and no swap", async () => {
    const preview = async (question: string, input: unknown) => w.call(await w.turn("alice", "PRIVATE_ABOUT_GROUP", w.both.id, question), "preview", { preview: input });
    const amount = (words: string) => ({ from: "QUESTION", words, fact: "" });
    expect(await preview("put some USDC in", { kind: "DEPOSIT", coin: "USDC", amount: amount("10") })).toMatchObject({ ok: false, code: "NOT_YOUR_WORDS" });
    expect(await preview("put 10 dollars in", { kind: "DEPOSIT", coin: "dollars", amount: amount("10") })).toMatchObject({ ok: false, code: "OUT_OF_RANGE" });
    expect(await preview("put USDC in", { kind: "DEPOSIT", coin: "USDC", amount: { from: "NONE", words: "", fact: "" } })).toMatchObject({ ok: false, code: "NOTHING_SAID" });
    expect(await preview("leave with half", { kind: "LEAVE", percent: "half" })).toMatchObject({ ok: false, code: "NOT_OFFERED" });
    expect(printed(await preview("swap 5 XLM", { kind: "SWAP", sell: "XLM", amount: amount("5") }))[0]).toMatch(/^not offered/);
  });

  it("hands over help passages that the answer can show", async () => {
    const turn = await w.turn("alice", "PRIVATE", null);
    const result = good(await w.call(turn, "explain", { topics: ["leaving", "nothing"] }));
    expect(result.passages).toHaveLength(1);
    expect(turn.passages.get(result.passages[0]!.ref as never)).toMatchObject({ title: "Leaving a group" });
    expect(await w.call(turn, "explain", { topics: ["nothing"] })).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });

  it("hands over every help text there is, whole", async () => {
    const all = knowledge.topics().map((t) => t.id);
    expect(all.length).toBeGreaterThan(60);
    for (let at = 0; at < all.length; at += 4) {
      const topics = all.slice(at, at + 4);
      const result = good(await w.call(await w.turn("alice", "PRIVATE", null), "explain", { topics }, { passages: knowledge }));
      expect(result.passages.map((p) => [p.title, p.text])).toEqual(knowledge.find(topics).map((p) => [p.title, p.text]));
    }
  });

  it("says what works in our words, and nothing of what it does not know", async () => {
    expect(printed(await ask("whats_available", "alice", {}, "PRIVATE", null))).toEqual([
      "Swapping one coin for the other: switched off · what works now",
      "Sending money: switched on, but its service is not running · what works now",
    ]);
    expect(printed(await ask("whats_available", "alice", {}, "PRIVATE", null, { about: "SWAP" }))).toHaveLength(1);
  });
});
