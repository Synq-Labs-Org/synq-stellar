/**
 * What a person reads. A figure that is a whole sentence of ours is printed as that sentence, with its source and time
 * and no label that says it again; dates are in words; nothing lent reads as nothing lent.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ToolDeps } from "../../../apps/api/src/assistant/tools/index.ts";
import type { ToolResult } from "../../../packages/assistant/src/shapes/index.ts";
import { olderPorts } from "./fakes.ts";
import { createWorld, type Name, type World } from "./world.ts";

let w: World;
beforeAll(async () => { w = await createWorld(); }, 180_000);
afterAll(async () => { await w?.close(); });

const MONTH = "(January|February|March|April|May|June|July|August|September|October|November|December)";
async function said(tool: string, input: object, group = w.both.id, who: Name = "alice", place: "GROUP" | "PRIVATE_ABOUT_GROUP" = "GROUP", over: Partial<ToolDeps> = {}) {
  const result: ToolResult = await w.call(await w.turn(who, place, group), tool, input, over);
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  return (result as Extract<ToolResult, { ok: true }>).facts.map((f) => f.printed.replace(/\{\{m_[a-z_]+\}\}/g, "Somebody"));
}
/** The printed line without its source and time. */
const value = (printed: string) => printed.replace(/ · (ledger|Sync records|signed rules)( [0-9]+ [A-Z][a-z]+)?( [0-9:]+ UTC)?(?= · |$)/, "");

describe("the rules", () => {
  it("read as sentences, with the end date in words and no label saying it again", async () => {
    const lines = await said("group_rules", { part: "IN_FORCE", rule: "NONE" });
    expect(value(lines[0]!)).toMatch(new RegExp(`^Your rules: the group holds USDC and XLM\\. They end on \\d{1,2} ${MONTH} \\d{4}\\.$`));
    expect(lines.map(value)).toContain("At least 10% of the USDC stays as cash.");
    for (const line of lines) {
      expect(value(line), line).toMatch(/^[A-Z].*\.$/);
      expect(line).not.toContain("signed rule ·");
      expect(line).toMatch(/ · signed rules [0-9:]+ UTC$/);
    }
    expect(lines.join(" ")).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it("say when none wait, and when none are signed", async () => {
    expect((await said("group_rules", { part: "PROPOSED", rule: "NONE" })).map(value)).toEqual(["No new rules are waiting."]);
    expect((await said("group_rules", { part: "IN_FORCE", rule: "NONE" }, w.empty.id)).map(value)).toEqual(["No rules are signed and in force."]);
  });

  it("carry that a proposed rule is not signed inside each sentence", async () => {
    const service = w.ports.assetGroups!.service!;
    const real = await service.terms(w.people.alice.userId, w.both.id);
    const assetGroups = { ...w.ports.assetGroups!, service: { ...service, terms: async () => ({ ...real, proposal: real.active }) } };
    const result = await w.call(await w.turn("alice", "GROUP", w.both.id), "group_rules", { part: "PROPOSED", rule: "NONE" }, { ports: { ...w.ports, assetGroups } as never });
    const lines = (result as Extract<ToolResult, { ok: true }>).facts.map((f) => f.printed);
    expect(lines.length).toBeGreaterThan(3);
    for (const line of lines) expect(line).toMatch(/^Proposed, not yet signed: /);
  });
});

describe("the money", () => {
  it("says nothing is lent out, and whose share is whose", async () => {
    expect((await said("group_money", { parts: ["LENT_OUT"] }, w.empty.id)).map(value)).toEqual(["Nothing is lent out."]);
    const all = await said("group_money", { parts: ["SHARES", "WAITING_WITHDRAWALS"] });
    expect(all.map(value)).toEqual(["Somebody holds a share of the money.", "Somebody holds a share of the money.", "No withdrawals are waiting to be paid."]);
  });

  describe("never says nothing is lent as if nothing were at risk while the agent may lend", () => {
    const lent = async (group = w.both.id, who: Name = "alice", over: Partial<ToolDeps> = {}) =>
      (await said("group_money", { parts: ["LENT_OUT"] }, group, who, "GROUP", over)).map(value);
    const may = "No USDC is lent out now, but today's rules let the agent lend it.";
    afterAll(() => { Object.assign(w.both.vault.active!, { paused: false, revoked: false }); });

    it("in a coin group, coin by coin, as the signed rules have it", async () => {
      // These rules name a pool for USDC and none for XLM.
      expect(await lent()).toEqual([may, "No XLM is lent out."]);
      expect(await lent(w.other.id, "mallory")).toEqual(["Nothing is lent out now, but today's rules let the agent lend USDC."]);
      w.both.vault.active!.paused = true;
      expect((await lent())[0]).toBe(may);
      w.both.vault.active!.paused = false;
      w.both.vault.active!.revoked = true;
      expect(await lent()).toEqual(["No USDC is lent out.", "No XLM is lent out."]);
      w.both.vault.active!.revoked = false;
    });

    it("says it is not known whether the agent may lend when the rules cannot be read", async () => {
      const service = w.ports.assetGroups!.service!;
      const assetGroups = { ...w.ports.assetGroups!, service: { ...service, terms: async () => { throw new Error("no answer"); } } };
      expect((await lent(w.both.id, "alice", { ports: { ...w.ports, assetGroups } as never }))[0])
        .toBe("No USDC is lent out now. Whether the agent may lend it is not known.");
    });

    it("in an older group, as its mandate has it", async () => {
      const older = olderPorts(w);
      const none = { strategies: async () => ({ idleAtoms: "1", totalAtoms: "1", debtAtoms: "0", debts: [], holdings: [] }), proposal: older.strategy!.proposal };
      const [first] = await older.mandate.list(w.people.alice.userId, w.older);
      const under = (state: string, more: object = {}) => lent(w.older, "alice", {
        ports: { ...older, strategy: none, mandate: { list: async () => [{ ...first!, state, params: { ...first!.params, agentExpiresAt: "1900000000", ...more } }] } } as never,
      });
      const open = "Nothing is lent out now, but today's rules let the agent lend.";
      expect(await under("ACTIVE")).toEqual([open]);
      expect(await under("PAUSED")).toEqual([open]);
      for (const [state, more] of [["EXPIRED", {}], ["ACTIVE", { agentExpiresAt: "1000" }], ["ACTIVE", { pools: [] }], ["ACTIVE", { agentBudget: "0" }]] as const) {
        expect(await under(state, more), `${state} ${JSON.stringify(more)}`).toEqual(["Nothing is lent out."]);
      }
      const deaf = { ...older, strategy: none, mandate: { list: async () => { throw new Error("no answer"); } } } as never;
      expect(await lent(w.older, "alice", { ports: deaf })).toEqual(["Nothing is lent out now. Whether the agent may lend is not known."]);
    });
  });
});

describe("what happened", () => {
  it("is told as sentences where the card is the whole of it", async () => {
    const lines = await said("group_history", { about: "ANY", limit: 20 });
    for (const line of lines.filter((l) => !/not (finished|done)$/.test(l))) expect(value(line), line).toMatch(/^[A-Z].*\.$/);
    expect(lines.map(value)).toContain("Rules approval confirmed on the ledger.");
  });
});
