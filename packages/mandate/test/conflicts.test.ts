import { describe, expect, it } from "vitest";
import {
  compileMandate, confirmPreferences, detectConflicts, extractCandidate, FIELD_NAMES, ruleBasedExtractor, unresolvedPreferences,
  type CompileInput, type PreferenceExtractor,
} from "../src/index.ts";
import { account, compileInput, confirmed, contract, preferences, USDC, USERS } from "./helpers.ts";

const withPrefs = (...list: ReturnType<typeof preferences>[]): CompileInput =>
  ({ ...compileInput(), confirmed: USERS.map((u, i) => confirmed(u, list[i] ?? preferences())) });

describe("P03-T03 disagreement", () => {
  it("P03-T03 incompatible duration and liquidity stay unresolved, with no params to execute", () => {
    const input = withPrefs(preferences({ horizonDays: 30, minLiquidBps: 8000 }), preferences({ horizonDays: 365, minLiquidBps: 500 }));
    const result = compileMandate(input);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result).not.toHaveProperty("params");
    expect(result).not.toHaveProperty("hash");
    expect(result.conflicts).toEqual([
      { type: "INCOMPATIBLE_VALUES", field: "horizonDays", members: USERS,
        values: [{ userId: "asha", value: 30 }, { userId: "bo", value: 365 }, { userId: "chen", value: 90 }] },
      { type: "INCOMPATIBLE_VALUES", field: "minLiquidBps", members: USERS,
        values: [{ userId: "asha", value: 8000 }, { userId: "bo", value: 500 }, { userId: "chen", value: 2000 }] },
    ]);
  });

  it("P03-T03 a missing confirmation or unresolved field names the member and field", () => {
    const silent = compileMandate({ ...compileInput(), confirmed: [confirmed("asha"), confirmed("bo")] });
    expect(silent).toEqual({ ok: false, conflicts: [{ type: "MISSING_CONFIRMATION", members: ["chen"] }] });

    const open = preferences();
    open.oracleMaxAgeSeconds = { status: "unresolved", reason: "NOT_STATED", unit: "seconds", sourceMessageIds: [] };
    expect(compileMandate(withPrefs(preferences(), open))).toEqual(
      { ok: false, conflicts: [{ type: "UNRESOLVED_FIELD", field: "oracleMaxAgeSeconds", members: ["bo"] }] });

    const nothing = detectConflicts(["asha"], [confirmed("asha", unresolvedPreferences())]);
    expect(nothing.map((c) => c.type === "UNRESOLVED_FIELD" && c.field)).toEqual(FIELD_NAMES);
  });

  it("P03-T03 borrowing disagreement is a conflict, and debt terms are not needed when nobody borrows", () => {
    const no = preferences({ borrowingAllowed: false, debtCapAtoms: "0" });
    for (const name of ["debtAsset", "debtCapAtoms", "minHealthBps"] as const) {
      Object.assign(no[name], { status: "unresolved", reason: "NOT_STATED" });
      delete (no[name] as { value?: unknown }).value;
    }
    const all = compileMandate(withPrefs(no, no, no));
    expect(all.ok && all.params.debt).toBeNull();
    const mixed = compileMandate(withPrefs(no, preferences(), no));
    expect(mixed.ok).toBe(false);
    expect(!mixed.ok && mixed.conflicts.map((c) => "field" in c && c.field)).toContain("borrowingAllowed");
  });

  it("P03-T03 internally impossible limits and unobserved protocols block compilation", () => {
    const bad = compileMandate(withPrefs(...USERS.map(() => preferences({ maxActionAtoms: "9", maxTurnoverAtoms: "8", maxExitDays: 100 }))));
    expect(!bad.ok && bad.conflicts.filter((c) => c.type === "INCONSISTENT_LIMITS")).toHaveLength(6);

    const unseen = compileMandate({ ...compileInput(), pools: compileInput().pools.filter((p) => p.protocol === "blend") });
    expect(unseen).toEqual({ ok: false, conflicts: [{ type: "PROTOCOL_NOT_OBSERVED", field: "protocols", protocol: "defindex", members: USERS }] });

    const wrongAsset = compileMandate(withPrefs(...USERS.map(() => preferences({ assets: [contract(11)] }))));
    expect(!wrongAsset.ok && wrongAsset.conflicts.map((c) => c.type)).toContain("ASSET_NOT_ALLOWED");
  });

  it("refuses an agent that is a member, past deadlines and duplicate addresses", () => {
    const input = compileInput();
    expect(() => compileMandate({ ...input, context: { ...input.context, agent: input.members[0]!.address } })).toThrow("AGENT_IS_MEMBER");
    expect(() => compileMandate({ ...input, context: { ...input.context, approvalDeadline: input.context.now } })).toThrow("DEADLINE_NOT_IN_FUTURE");
    expect(() => compileMandate({ ...input, members: [input.members[0]!, { userId: "x", address: input.members[0]!.address }] })).toThrow("MEMBER_DUPLICATE");
  });
});

describe("extraction and confirmation", () => {
  const messages = [
    { id: "a1", authorId: "asha", text: "hello all\nhorizon: 90 days\nliquidity minimum: 20%\nmax action: 100.5 USDC\nborrowing: no\nturnover period: 1 day" },
    { id: "a2", authorId: "asha", text: `assets: ${USDC}\nprotocols: Blend, defindex\nI would never go above 3% exposure` },
    { id: "b1", authorId: "bo", text: "horizon: 5 days" },
  ];

  it("reads only explicit lines from the member's own messages and labels itself rule-based", async () => {
    const candidate = await extractCandidate(ruleBasedExtractor, "asha", messages);
    expect(candidate.status).toBe("CANDIDATE");
    expect(candidate.extractor.kind).toBe("rule-based");
    const p = candidate.preferences;
    expect(p.horizonDays).toEqual({ status: "set", value: 90, unit: "days", sourceMessageIds: ["a1"] });
    expect(p.minLiquidBps).toMatchObject({ value: 2000 });
    expect(p.maxActionAtoms).toMatchObject({ value: "1005000000", unit: "atoms" });
    expect(p.borrowingAllowed).toMatchObject({ value: false });
    expect(p.turnoverPeriodSeconds).toMatchObject({ value: 86400 });
    expect(p.protocols).toMatchObject({ value: ["blend", "defindex"], sourceMessageIds: ["a2"] });
    expect(p.maxPoolExposureBps.status).toBe("unresolved");
  });

  it("leaves contradictions and unreadable values unresolved", async () => {
    const candidate = await extractCandidate(ruleBasedExtractor, "asha", [
      { id: "1", authorId: "asha", text: "horizon: 30 days\nmax action: a lot\nliquidity minimum: 101%" },
      { id: "2", authorId: "asha", text: "horizon: 60 days" },
    ]);
    expect(candidate.preferences.horizonDays).toMatchObject({ status: "unresolved", reason: "CONTRADICTORY_STATEMENTS", sourceMessageIds: ["1", "2"] });
    expect(candidate.preferences.maxActionAtoms).toMatchObject({ status: "unresolved", reason: "UNREADABLE_VALUE" });
    expect(candidate.preferences.minLiquidBps.status).toBe("unresolved");
  });

  it("rejects model output that cites another member's message, adds fields or uses the wrong unit", async () => {
    const model = (output: unknown): PreferenceExtractor => ({ kind: "model", name: "test double", extract: async () => output });
    const citing = preferences({}, ["b1"]);
    await expect(extractCandidate(model(citing), "asha", messages)).rejects.toThrow("SOURCE_MESSAGE_UNKNOWN");
    await expect(extractCandidate(model(preferences({}, [])), "asha", messages)).rejects.toThrow("SOURCE_MESSAGE_MISSING");
    await expect(extractCandidate(model({ ...preferences({}, ["a1"]), extra: 1 }), "asha", messages)).rejects.toThrow("PREFERENCES_INVALID");
    const wrongUnit = { ...preferences({}, ["a1"]), horizonDays: { status: "set", value: 3, unit: "months", sourceMessageIds: ["a1"] } };
    await expect(extractCandidate(model(wrongUnit), "asha", messages)).rejects.toThrow("PREFERENCES_INVALID");
  });

  it("only the member can confirm their candidate", async () => {
    const candidate = await extractCandidate(ruleBasedExtractor, "asha", messages);
    expect(() => confirmPreferences(candidate, "bo", new Date(0))).toThrow("CONFIRMATION_NOT_OWNER");
    expect(compileMandate({ ...compileInput(), members: [{ userId: "asha", address: account(1) }],
      confirmed: [candidate as never] }).ok).toBe(false);
  });
});
