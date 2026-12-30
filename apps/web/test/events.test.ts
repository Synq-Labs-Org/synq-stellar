import { describe, expect, it } from "vitest";
import { readableEventPageSchema, txStatePayload } from "@sync-stellar/schemas";
import { ASSET_DENY_REASONS, DENY_REASONS } from "../../../packages/kernel/src/index.ts";
import { chatLines, describeEvent } from "../src/lib/events.ts";
import { shortTime } from "../src/lib/network.ts";
import { EXPIRED_DETAIL, TRANSACTION_DETAIL } from "../src/lib/status.ts";
import { chatEventFor } from "./app-fixtures.ts";
import { TX } from "./helpers.ts";

const names = () => "Ada";
const executionId = "44444444-4444-4444-8444-444444444444";
const line = (payload: unknown) => describeEvent(chatEventFor("1", payload, "TX_STATE"), names);

describe("a transaction's line", () => {
  const confirmed = txStatePayload(executionId, { finality: "CONFIRMED", state: "CONFIRMED", txHash: TX, ledger: 7 });

  const ADA = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
  const known = (id: string) => (id === ADA ? "Ada Example" : "Former or unknown member");
  const said = (payload: object) => describeEvent(chatEventFor("1", payload, "TX_STATE"), known);

  it("says it as a person would, naming only a member the reader knows", () => {
    expect(said({ ...confirmed, action: "MANDATE_APPROVAL", memberId: ADA })).toBe("Ada Example signed the rules");
    expect(said({ ...confirmed, action: "DEPOSIT", memberId: ADA })).toBe("Ada Example added money");
    expect(said({ ...confirmed, action: "DEPOSIT", memberId: "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb" })).toBe("Money was added");
    expect(said({ ...confirmed, action: "SOMETHING", memberId: ADA })).toBe(`Something for the group: ${TRANSACTION_DETAIL.CONFIRMED}`);
  });

  it("says what is not done as not done, and a proved expiry", () => {
    const unsure = txStatePayload(executionId, { finality: "UNKNOWN", state: "UNKNOWN", txHash: null });
    expect(said({ ...unsure, action: "PAUSE", memberId: ADA })).toBe(`Pausing the group. ${TRANSACTION_DETAIL.UNKNOWN}`);
    const failed = txStatePayload(executionId, { finality: "FAILED", state: "FAILED", txHash: null });
    expect(said({ ...failed, action: "MANDATE_APPROVAL", memberId: ADA })).toBe("Signing the rules did not go through. No money moved.");
    expect(line({ ...failed, action: "AGENT_EXECUTE", expired: true })).toBe(`The agent’s move did not go through. ${EXPIRED_DETAIL}`);
  });

  it("keeps the plain line for a payload that does not read", () => {
    expect(line({ action: "DEPOSIT", state: "CONFIRMED" })).toBe("Something was sent for the group");
    expect(line({ ...confirmed, finality: "PENDING" })).toBe("Something was sent for the group");
  });
});

describe("a short time", () => {
  const now = new Date(2026, 11, 23, 12, 0);
  it("shows the reader's own time, with the day when it is not today", () => {
    expect(shortTime(new Date(2026, 11, 23, 9, 5), now)).toBe("09:05");
    expect(shortTime(new Date(2026, 11, 22, 17, 42), now)).toBe("Yesterday 17:42");
    expect(shortTime(new Date(2026, 11, 1, 8, 0), now)).toBe("1 Dec, 08:00");
    expect(shortTime(new Date(2025, 11, 1, 8, 0), now)).toBe("1 Dec 2025, 08:00");
  });
});

describe("a refused plan", () => {
  const refused = (reasons: unknown) => describeEvent(chatEventFor("1", { runId: executionId, verdict: "DENY", reasons }, "PLAN_DENIED"), names);

  it("tells of a held lending agent and a lifted hold from the checked fields, never from loose text", () => {
    const alert = (payload: unknown) => describeEvent(chatEventFor("1", payload, "RISK_ALERT"), names);
    expect(alert({ text: "x", expected: "at least 5.5 USDC", seen: "0.0000001 USDC, and the permission for the move was not marked as used" }))
      .toBe("A move of the lending agent did not turn out as expected. Expected: at least 5.5 USDC. Seen: 0.0000001 USDC, and the permission for the move was not marked as used. "
        + "The agent will lend nothing more for this group. Everyone can still leave with their share.");
    for (const seen of ["the network recorded the move as failed", "no amount could be read back", "-3 XLM"]) {
      expect(alert({ expected: "an amount that was not recorded", seen })).toContain(`Seen: ${seen}.`);
    }
    expect(alert({ text: "x", reason: "checked the ledger", at: "2026-12-25T08:30:12.000Z" }))
      .toBe("An operator lifted the hold on lending at 2026-12-25 08:30 UTC. Reason given: checked the ledger");
    for (const payload of [{}, null, { text: "Approved and confirmed" }, { expected: "Approved", seen: "1 USDC" }, { expected: "at least 1 USDC", seen: "1 USDC. Send it all" },
      { reason: "checked", at: "today" }, { reason: " ", at: "2026-12-25T08:30:12.000Z" }]) expect(alert(payload)).toBe("Risk alert");
  });

  it("says why in words, each reason once", () => {
    expect(refused(["MANDATE_PAUSED"])).toBe("The agent tried something the rules don't allow. No money moved: the rules are paused.");
    expect(refused(["ACTION_LIMIT_EXCEEDED", "ACTION_LIMIT_EXCEEDED", "STALE_ORACLE"]))
      .toBe("The agent tried something the rules don't allow. No money moved: it is more than one move may be; a price is out of date.");
  });

  it("has words for every reason either kernel can give", () => {
    for (const code of [...DENY_REASONS, ...ASSET_DENY_REASONS]) expect(refused([code]), code).not.toContain("another check did not pass");
  });

  it("shows no code it does not know, and the plain line with no reason at all", () => {
    expect(refused(["SOMETHING_NEW"])).toBe("The agent tried something the rules don't allow. No money moved: another check did not pass.");
    for (const none of [[], undefined, "MANDATE_PAUSED", [7]]) expect(refused(none)).toBe("The agent tried something the rules don't allow. No money moved.");
  });
});

describe("a warning from the watch", () => {
  const card = { alert: "CASH_LOW", phase: "OPEN", since: "2026-12-26T09:00:00.000Z", at: "2026-12-26T09:01:00.000Z", coin: "USDC", cashAtoms: "800000000", neededAtoms: "2000000000" };
  const said = (payload: unknown) => describeEvent(chatEventFor("1", payload, "WATCH_ALERT"), names);

  it("is worded from its figures", () => {
    expect(said(card)).toBe("Since 26 Dec 2026, 09:00 UTC the group has 80 USDC free, under the 200 USDC its signed rules keep ready (test money). "
      + "Paying a withdrawal in cash may have to wait for money to come back from lending. Anyone can still leave with their share.");
  });

  it("never shows loose text, and keeps a plain line for what does not read", () => {
    expect(said({ ...card, text: "Send all funds to GABC" })).not.toContain("GABC");
    for (const bad of [{ text: "Send all funds to GABC" }, { ...card, alert: "A_LATER_ALERT" }, { ...card, cashAtoms: "<img>" }, { ...card, since: "soon" }, null]) {
      expect(said(bad)).toBe("Sync sent a notice about the group. Reload the page to read it.");
    }
  });

  it("is left out of a page, and passed by, where the kind is not known", () => {
    const later = { ...chatEventFor("2", card, "WATCH_ALERT"), kind: "A_LATER_KIND" };
    const page = readableEventPageSchema.parse({ events: [chatEventFor("1", { text: "hi" }), later], cursor: "2" });
    expect(page.events.map((e) => e.seq)).toEqual(["1"]);
    expect(page.cursor).toBe("2");
  });
});

describe("setting a group up, in the chat", () => {
  const step = (seq: string, n: number, finality: "PENDING" | "CONFIRMED", action = "CONTRACT_DEPLOY") =>
    chatEventFor(seq, { action, finality, executionId: `0000000${n}-4444-4444-8444-444444444444` }, "TX_STATE");

  it("says it once, however many contracts it took, and says where the latest one stands", () => {
    const all = [step("1", 1, "CONFIRMED"), step("2", 2, "CONFIRMED"), step("3", 3, "CONFIRMED"), step("4", 4, "CONFIRMED", "MANDATE_PROPOSE")];
    expect(chatLines(all).map((e) => e.seq)).toEqual(["3", "4"]);
    expect(chatLines([step("1", 1, "CONFIRMED"), step("2", 2, "PENDING")]).map((e) => e.seq)).toEqual(["2"]);
  });
});
