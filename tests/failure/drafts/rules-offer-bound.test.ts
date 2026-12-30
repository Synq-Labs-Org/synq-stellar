/**
 * A rules draft may offer a figure from the chat as a button that puts it in the field.
 * The money limits and the agent's days are upper limits: "spend at most 100 USDC a day",
 * "the agent may act for 30 days". A figure said as a lower bound ("at least 100 USDC a day")
 * is the opposite wish, and must not be offered as the field's maximum. Percentage rules
 * already refuse an opposite-bound offer; the money rules and `agentDays` must too.
 */
import { describe, expect, it } from "vitest";
import { readRules, type RuleSaid, type RulesContext } from "../../../packages/assistant/src/words/drafting/rules.ts";

const POOL = `C${"A".repeat(55)}`;
const context: RulesContext = { asker: "ada", coins: ["USDC"], periodSeconds: 86_400, pools: { USDC: POOL } };
const message = (author: string, text: string): RuleSaid => ({
  messageId: "m1", author, at: "2026-12-26T00:00:01.000Z", text,
});

describe("A lower-bound figure in the rules draft is not offered as an upper limit", () => {
  it("does not offer 'at least 100 USDC a day' as the daily maximum", () => {
    for (const author of ["ada", "ravi"]) {
      const [field] = readRules([message(author, "spend at least 100 USDC a day")], context);
      expect(field).toMatchObject({ rule: "maxPeriodSpend", coin: "USDC", change: null });
      expect(field!.said[0]!.offer).toBeNull();
    }
  });

  it("does not offer 'more than', 'over' or 'no less than' as a money maximum", () => {
    for (const text of [
      "spend more than 100 USDC a day",
      "spend over 100 USDC a day",
      "spend no less than 100 USDC a day",
      "spend at least 100 USDC in total",
      "spend more than 100 USDC in total",
      "spend no less than 100 USDC in total",
    ]) {
      for (const author of ["ada", "ravi"]) {
        const fields = readRules([message(author, text)], context);
        expect(fields.length, text).toBeGreaterThan(0);
        for (const field of fields) expect(field.said[0]!.offer, `${author}: ${text} -> ${field.rule}`).toBeNull();
      }
    }
  });

  it("does not offer 'at least 30 days' or 'more than 30 days' as the agent's maximum days", () => {
    for (const text of [
      "the agent may act for at least 30 days",
      "the agent may act for more than 30 days",
      "the agent may act for over 30 days",
    ]) {
      for (const author of ["ada", "ravi"]) {
        const [field] = readRules([message(author, text)], context);
        expect(field, `${author}: ${text}`).toMatchObject({ rule: "agentDays", change: null });
        expect(field!.said[0]!.offer, `${author}: ${text}`).toBeNull();
      }
    }
  });

  it("still offers a figure said as an upper bound", () => {
    const [daily] = readRules([message("ada", "spend at most 100 USDC a day")], context);
    expect(daily).toMatchObject({ rule: "maxPeriodSpend", change: { rule: "maxPeriodSpend", coin: "USDC", atoms: "1000000000" } });
    expect(daily!.said[0]!.offer).not.toBeNull();
  });

  const offered = (text: string, periodSeconds = 86_400) =>
    readRules([message("ada", text)], { ...context, periodSeconds }).find((f) => f.rule === "maxPeriodSpend")?.said[0]?.offer ?? null;

  it("does not offer a figure for one period as the limit of another", () => {
    for (const text of ["change the weekly limit to 100 USDC", "change our limit to 100 USDC a month", "change our limit to 100 USDC every 2 days"]) {
      expect(offered(text), text).toBeNull();
    }
    expect(offered("change the daily limit to 100 USDC", 604_800)).toBeNull();
  });

  it("still offers it for the group's own period", () => {
    const hundred = { rule: "maxPeriodSpend", coin: "USDC", atoms: "1000000000" };
    expect(offered("change the daily limit to 100 USDC")).toMatchObject(hundred);
    expect(offered("change the weekly limit to 100 USDC", 604_800)).toMatchObject(hundred);
    expect(offered("change the period limit to 100 USDC")).toMatchObject(hundred);
  });
});
