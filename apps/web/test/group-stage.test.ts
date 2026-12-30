/** LOCAL_UNIT. Where a group stands, and the one line under its header. */
import { describe, expect, it } from "vitest";
import type { AssetTermsView } from "@sync-stellar/schemas";
import { beforeOpen, groupStage, needsYes, stateLine, type Section, type StageInput } from "../src/lib/group-stage.ts";

const NOW = Date.parse("2026-12-25T12:00:00Z");
const LATER = "2027-12-25T12:00:00Z";
const listed = (...approved: [string, boolean][]) => approved.map(([address, yes]) => ({ address, userId: address, approved: yes }));
const terms = (active: Record<string, unknown> | null, proposal: [string, boolean][] | null = null) => ({
  vault: null,
  active: active && { paused: false, agentRevoked: false, expiresAt: LATER, members: listed(["ME", true], ["BO", true]), ...active },
  proposal: proposal && { members: listed(...proposal) },
}) as unknown as AssetTermsView;
const at = (over: Partial<StageInput> = {}) => groupStage({ kind: "coins", status: "READY", terms: terms({}), totalShares: "5", holders: ["ME", "BO"], me: "ME", now: NOW, ...over });
const SECTIONS: Section[] = ["money", "decisions", "strategies", "activity", "members"];
const lines = (stage: ReturnType<typeof at>) => SECTIONS.map((s) => stateLine(stage, s, "ME", (a) => (a === "ME" ? "you" : "Noor"))?.text ?? null);
const none = SECTIONS.map(() => null);

describe("what cannot be read", () => {
  it.each([
    ["the kind of group", { kind: "reading" as const }, "reading"],
    ["a kind that failed", { kind: "unread" as const }, "unread"],
    ["its rules", { terms: null }, "unknown"],
    ["shares with no rules ever in force", { terms: terms(null) }, "unknown"],
  ])("says nothing for %s", (_, over, phase) => {
    const stage = at(over);
    expect(stage.phase).toBe(phase);
    expect(lines(stage)).toEqual(none);
    expect(needsYes(stage)).toBe(false);
    expect(beforeOpen(stage.phase)).toBe(false);
  });

  it("does not call an unread total an empty group", () => {
    expect(at({ totalShares: null }).phase).toBe("running");
  });

  it("never says everyone signed while the holders are unread", () => {
    const stage = at({ holders: null, terms: terms({}, [["ME", true], ["BO", true]]) });
    expect(stage.proposal?.for).toBe("signed");
    expect(lines(stage)).toEqual(none);
  });
});

describe("before the group is open", () => {
  it.each([
    ["people still coming", { kind: "gathering" as const }, "gathering"],
    ["not started", { status: "NOT_STARTED" as const }, "gathering"],
    ["contracts being set up", { status: "PENDING" as const }, "setting-up"],
    ["no rules", { terms: terms(null), totalShares: "0" }, "no-rules"],
    ["first rules waiting", { terms: terms(null, [["ME", false]]), totalShares: "0" }, "signing"],
    ["first rules signed by all", { terms: terms(null, [["ME", true]]), totalShares: null }, "signed"],
  ])("%s: getting started, and no line", (_, over, phase) => {
    const stage = at(over);
    expect(stage.phase).toBe(phase);
    expect(beforeOpen(stage.phase)).toBe(true);
    expect(lines(stage)).toEqual(none);
  });

  it("leaves a group of the earlier kind alone", () => {
    const stage = at({ kind: "old" });
    expect([beforeOpen(stage.phase), ...lines(stage)]).toEqual([false, ...none]);
  });
});

describe("the line, once open", () => {
  const all = (text: string) => SECTIONS.map(() => text);
  it("says paused on every tab, before anything else", () => {
    const stage = at({ totalShares: "0", terms: terms({ paused: true, agentRevoked: true }, [["ME", false]]) });
    expect(lines(stage)).toEqual(all("Paused. You can still take your money out."));
  });
  it("asks for no money once the rules have ended, and leaves saying so to their notice", () => {
    expect(lines(at({ totalShares: "0", terms: terms({ expiresAt: "2026-12-25T11:00:00Z" }) }))).toEqual(none);
  });
  it("says a stopped agent on every tab", () => {
    expect(lines(at({ terms: terms({ agentRevoked: true }) }))).toEqual(all("The agent is stopped. You can still take money out."));
  });
  it("asks for the first money, except on Money", () => {
    expect(lines(at({ totalShares: "0" }))).toEqual([null, "Agreed. Next: add money", "Add money first", "Start with the first money", "Everyone is in. Add money"]);
  });
  it("asks for the reader's yes, except where the rules themselves stand", () => {
    const stage = at({ terms: terms({}, [["BO", false], ["ME", false]]) });
    expect(lines(stage)).toEqual(["New rules need your yes", null, "New rules could change this", "Your yes is still needed", "Waiting for you and Noor"]);
    expect(needsYes(stage)).toBe(true);
  });
  it("says nothing once the reader has signed and others have not", () => {
    const stage = at({ terms: terms({}, [["ME", true], ["BO", false]]) });
    expect([needsYes(stage), ...lines(stage)]).toEqual([false, ...none]);
  });
  it("says that rules leave the reader out while they hold shares", () => {
    const stage = at({ terms: terms({}, [["BO", false]]) });
    expect(lines(stage)[0]).toBe("New rules leave you out");
  });
  it("offers to start rules everyone signed", () => {
    expect(lines(at({ terms: terms({}, [["ME", true], ["BO", true]]) }))[0]).toBe("Everyone signed. Start the new rules");
  });
});
