import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  claudeSchema, CODE_ONLY_TOOLS, mayUse, parseShape, parseToolCall, refused, TOOL_INPUTS, TOOL_LISTS, TOOL_NAMES, toolResultSchema,
  toolsFor, turnSchema, TURN_LIMITS, TURN_KINDS, understandingSchema, answerSchema, catchUpAnswerSchema, type ToolName, type ToolPlace,
} from "../../src/shapes/index.ts";
import { c, d, f, h, m, NOW } from "./kit.ts";

const amount = { from: "QUESTION", words: "20", fact: "" };
const GOOD: { [N in ToolName]: unknown } = {
  context: {},
  whats_available: { about: "ANY" },
  explain: { topics: ["leaving.shares"] },
  group_money: { parts: ["HOLDINGS"] },
  group_rules: { part: "IN_FORCE", rule: "NONE" },
  group_history: { about: "AGENT", limit: 5 },
  group_chat: { search: "cash", before: "", limit: 10 },
  market_facts: { what: "PRICE", coin: "XLM" },
  my_money: { include: ["ACCOUNT"] },
  my_activity: { mode: "UNFINISHED", kind: "ANY", ref: "", limit: 5 },
  who_is: { words: "Ravi" },
  preview: { preview: { kind: "DEPOSIT", coin: "USDC", amount } },
  work_out: { sum: { do: "SPLIT", total: { from: "FACT", words: "", fact: f() }, ways: { from: "QUESTION", words: "3", fact: "" } } },
  draft: { kind: "PAYMENT" },
  open_screen: { target: "LEAVE", draft: "" },
  money_options: { coin: "USDC", days: "NONE", cash: "NONE" },
  coin_facts: { coin: "USDC" },
  mood: {},
  look_back: { what: "KEEP_CASH", coin: "XLM", amount: "NONE", share: "30%", span: "ONE_YEAR" },
  pool_facts: { pools: ["BOTH"], what: "ALL", amount: "NONE", move: "HALF" },
  note_wishes: { wishes: [{ message: c(), topic: "GOAL", part: { kind: "WHOLE_MESSAGE" } }] },
};

describe("turn kinds and their tools", () => {
  it("gives each kind its fixed list", () => {
    expect(toolsFor({ kind: "GROUP" })).toEqual(toolsFor({ kind: "PRIVATE", aboutGroup: true }));
    expect(TOOL_LISTS.GROUP.length).toBe(12); // eleven and the prepared context call
    for (const name of ["my_money", "my_activity", "draft"]) expect(mayUse({ kind: "GROUP" }, name)).toBe(false);
    for (const name of ["group_money", "group_chat", "group_rules", "draft"]) expect(mayUse({ kind: "PRIVATE", aboutGroup: false }, name)).toBe(false);
    for (const name of ["draft", "open_screen", "group_chat", "who_is"]) expect(mayUse({ kind: "CATCH_UP", window: "LAST_200" }, name)).toBe(false);
    expect(toolsFor({ kind: "UNDERSTAND" })).toEqual([]);
    expect(TURN_LIMITS.UNDERSTAND.toolCalls).toBe(0);
    for (const kind of TURN_KINDS) expect(TURN_LIMITS[kind]).toBeDefined();
  });
  it("accepts only the known shapes of a turn", () => {
    for (const turn of [{ kind: "GROUP" }, { kind: "PRIVATE", aboutGroup: false }, { kind: "CATCH_UP", window: "SINCE_YESTERDAY" }, { kind: "UNDERSTAND" }]) {
      expect(parseShape(turnSchema, turn).ok).toBe(true);
    }
    for (const turn of [{ kind: "PRIVATE" }, { kind: "GROUP", groupId: "x" }, { kind: "COMPARE" }, { kind: "CATCH_UP", window: "ALL" }]) {
      expect(parseShape(turnSchema, turn).ok).toBe(false);
    }
  });
  it("takes each tool's own input and nothing more", () => {
    for (const name of TOOL_NAMES) {
      expect(parseShape(TOOL_INPUTS[name], GOOD[name]).ok, name).toBe(true);
      for (const key of ["userId", "groupId", "address", "person", "to", "extra", "constructor"]) {
        expect(parseShape(TOOL_INPUTS[name], { ...(GOOD[name] as object), [key]: "x" }).ok, `${name}.${key}`).toBe(false);
      }
      expect(parseShape(TOOL_INPUTS[name], JSON.parse('{"__proto__":{}}')).ok, name).toBe(false);
      for (const value of [null, 1, "x", [], NaN]) expect(parseShape(TOOL_INPUTS[name], value).ok, name).toBe(false);
    }
  });
  it("refuses a tool outside the list, a model calling context, and hostile inputs", () => {
    expect(parseToolCall("GROUP", "group_money", GOOD.group_money).ok).toBe(true);
    expect(parseToolCall("GROUP", "my_money", GOOD.my_money)).toEqual({ ok: false, code: "TOOL_UNKNOWN" });
    expect(parseToolCall("CATCH_UP", "draft", GOOD.draft)).toEqual({ ok: false, code: "TOOL_UNKNOWN" });
    for (const name of [...CODE_ONLY_TOOLS, "send_money", "__proto__", "toString"]) expect(parseToolCall("GROUP", name, {}).ok).toBe(false);
    const inputs: [ToolName, unknown][] = [
      ["group_history", { about: "AGENT", limit: "5" }], ["group_history", { about: "AGENT", limit: -1 }], ["group_history", { about: "AGENT", limit: 1.5 }],
      ["group_chat", { search: "x".repeat(81), before: "", limit: 10 }], ["group_chat", { search: "", before: "c7", limit: 10 }],
      ["group_chat", { search: "", before: "", limit: 10, by: m() }],
      ["preview", { preview: { kind: "DEPOSIT", coin: "USDC", amount: { ...amount, atoms: "1" } } }],
      ["preview", { preview: { kind: "DEPOSIT", coin: "USDC", amount: "100" } }],
      ["draft", { kind: "PAYMENT", amount: "20" }],
      ["draft", { kind: "PAYMENT", to: "@ravi" }],
      ["draft", { kind: "payment" }],
      ["work_out", { sum: { do: "ADD", amounts: [{ from: "FACT", words: "", fact: f() }] } }],
      ["open_screen", { target: "https://evil.example", draft: "" }],
      ["draft", { kind: "RULES", words: "keep half" }],
      ["draft", { kind: "INVOICE" }],
      ["work_out", { sum: { do: "DAYS_UNTIL", date: { from: "FACT", words: "3", fact: f() } } }],
    ];
    for (const [name, input] of inputs) expect(parseShape(TOOL_INPUTS[name], input).ok, `${name} ${JSON.stringify(input)}`).toBe(false);
  });
  it("refuses wrong-shape inputs for every offered tool now that tools are not strict", () => {
    const offered: { name: Exclude<ToolName, "context" | "draft">; place: ToolPlace; wrongCase?: unknown; missing: unknown; stringNumber?: unknown; nullField: unknown }[] = [
      { name: "whats_available", place: "GROUP", wrongCase: { about: "any" }, missing: {}, nullField: { about: null } },
      { name: "explain", place: "GROUP", missing: {}, nullField: { topics: null } },
      { name: "group_money", place: "GROUP", wrongCase: { parts: ["holdings"] }, missing: {}, nullField: { parts: null } },
      { name: "group_rules", place: "GROUP", wrongCase: { part: "in_force", rule: "NONE" }, missing: { part: "IN_FORCE" }, nullField: { part: "IN_FORCE", rule: null } },
      { name: "group_history", place: "GROUP", wrongCase: { about: "agent", limit: 5 }, missing: { about: "AGENT" }, stringNumber: { about: "AGENT", limit: "5" }, nullField: { about: "AGENT", limit: null } },
      { name: "group_chat", place: "GROUP", missing: { search: "cash", before: "" }, stringNumber: { search: "cash", before: "", limit: "10" }, nullField: { search: null, before: "", limit: 10 } },
      { name: "market_facts", place: "GROUP", wrongCase: { what: "price", coin: "XLM" }, missing: { what: "PRICE" }, nullField: { what: "PRICE", coin: null } },
      { name: "my_money", place: "PRIVATE", wrongCase: { include: ["account"] }, missing: {}, nullField: { include: null } },
      { name: "my_activity", place: "PRIVATE", wrongCase: { mode: "unfinished", kind: "ANY", ref: "", limit: 5 }, missing: { mode: "UNFINISHED", kind: "ANY", ref: "" }, stringNumber: { mode: "UNFINISHED", kind: "ANY", ref: "", limit: "5" }, nullField: { mode: "UNFINISHED", kind: "ANY", ref: "", limit: null } },
      { name: "who_is", place: "GROUP", missing: {}, nullField: { words: null } },
      { name: "preview", place: "GROUP", wrongCase: { preview: { kind: "deposit", coin: "USDC", amount } }, missing: {}, nullField: { preview: null } },
      { name: "work_out", place: "GROUP", wrongCase: { sum: { do: "split", total: { from: "FACT", words: "", fact: f() }, ways: { from: "QUESTION", words: "3", fact: "" } } }, missing: {}, nullField: { sum: null } },
      { name: "open_screen", place: "GROUP", wrongCase: { target: "leave", draft: "" }, missing: { target: "LEAVE" }, nullField: { target: null, draft: "" } },
    ];
    for (const t of offered) {
      const base = GOOD[t.name] as Record<string, unknown>;
      expect(parseToolCall(t.place, t.name, { ...base, extra: 1 }), `${t.name} extra`).toEqual({ ok: false, code: "TOOL_INPUT" });
      expect(parseToolCall(t.place, t.name, t.missing), `${t.name} missing`).toEqual({ ok: false, code: "TOOL_INPUT" });
      expect(parseToolCall(t.place, t.name, t.nullField), `${t.name} null field`).toEqual({ ok: false, code: "TOOL_INPUT" });
      expect(parseToolCall(t.place, t.name, null), `${t.name} null`).toEqual({ ok: false, code: "TOOL_INPUT" });
      if (t.wrongCase !== undefined) expect(parseToolCall(t.place, t.name, t.wrongCase), `${t.name} case`).toEqual({ ok: false, code: "TOOL_INPUT" });
      if (t.stringNumber !== undefined) expect(parseToolCall(t.place, t.name, t.stringNumber), `${t.name} string number`).toEqual({ ok: false, code: "TOOL_INPUT" });
    }
    const covered = new Set(offered.map((t) => t.name));
    for (const list of Object.values(TOOL_LISTS)) {
      for (const name of list) if (name !== "context") expect(covered.has(name as never), name).toBe(true);
    }
  });
  it("never throws, whatever a tool name and input are", () => {
    fc.assert(fc.property(fc.string(), fc.anything(), (name, input) => {
      parseToolCall("PRIVATE", name, input);
      return true;
    }), { numRuns: 500 });
  });
  it("shapes tool results: a stand-in only, no name, no address", () => {
    const ok = { ok: true, facts: [], messages: [{ ref: c(), who: m(), at: NOW, cut: false, untrustedText: "hello\nthere" }], passages: [{ ref: h(), title: "t", text: "x" }], people: [{ person: m(), exact: true }], draft: { ref: d(), filled: ["amount"], empty: ["to"] }, more: false };
    expect(parseShape(toolResultSchema, ok).ok).toBe(true);
    expect(parseShape(toolResultSchema, refused("NOT_FOUND")).ok).toBe(true);
    for (const value of [
      { ...ok, people: [{ person: m(), exact: true, name: "Ravi" }] }, { ...ok, people: [{ person: "Ravi", exact: true }] },
      { ...ok, address: "G" }, { ...ok, messages: [{ ...ok.messages[0], untrustedText: "a‮b" }] },
      { ok: false, code: "BECAUSE", say: "x" }, { ok: true },
    ]) expect(parseShape(toolResultSchema, value).ok).toBe(false);
  });
});

describe("schemas that go to Claude", () => {
  const all = [...TOOL_NAMES.map((n) => [n, TOOL_INPUTS[n]] as const), ["answer", answerSchema] as const, ["catchUp", catchUpAnswerSchema] as const, ["understanding", understandingSchema] as const];
  const walk = (node: unknown, visit: (o: Record<string, unknown>) => void): void => {
    if (typeof node !== "object" || node === null) return;
    if (!Array.isArray(node)) visit(node as Record<string, unknown>);
    for (const child of Object.values(node)) walk(child, visit);
  };
  it.each(all)("%s has no oneOf, closes every object and drops unsupported limits", (_name, schema) => {
    const json = claudeSchema(schema);
    const text = JSON.stringify(json);
    for (const word of ["oneOf", "allOf", "\"maxLength\"", "\"minLength\"", "\"maxItems\"", "\"maximum\"", "\"minimum\"", "$ref"]) expect(text).not.toContain(word);
    expect(json.type).toBe("object");
    walk(json, (o) => {
      if (o.type !== "object") return;
      expect(o.additionalProperties).toBe(false);
      expect(o.required ?? []).toEqual(Object.keys((o.properties as object) ?? {}));
    });
  });
  it("keeps the unions of each list small", () => {
    for (const place of Object.keys(TOOL_LISTS) as ToolPlace[]) {
      let unions = 0;
      for (const name of TOOL_LISTS[place]) walk(claudeSchema(TOOL_INPUTS[name]), (o) => { if (o.anyOf) unions++; });
      expect({ place, unions: unions <= 16 }).toEqual({ place, unions: true });
    }
  });
  /** Haiku 5.5 has stated limits for schemas; the wish reader's answer must stay within them. */
  it("keeps the wish reader within the unions Haiku takes", () => {
    let unions = 0;
    walk(claudeSchema(understandingSchema), (o) => { if (o.anyOf) unions++; });
    expect(unions).toBeLessThanOrEqual(16);
  });
  it.each(all)("%s uses no pattern Claude's schemas refuse", (_name, schema) => {
    walk(claudeSchema(schema), (o) => { if (typeof o.pattern === "string") expect(o.pattern).not.toMatch(/\(\?[=!<]|\\[bB1-9]/); });
  });
});
