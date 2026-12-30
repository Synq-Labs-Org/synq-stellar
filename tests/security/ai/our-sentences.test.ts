/**
 * A sentence of ours is true of some record. A fooled model chooses which record it stands beside. "This was not done",
 * shown about an old cancelled payment to somebody whose new one went through, invites them to pay a second time.
 */
import { describe, expect, it } from "vitest";
import { checkAnswer } from "../../../packages/assistant/src/check/index.ts";
import { createTurnNames, type Unnamed } from "../../../packages/assistant/src/pack/names.ts";
import { newTurnSalt } from "../../../packages/assistant/src/shapes/index.ts";

const names = createTurnNames(newTurnSalt());
const me = names.person("user-a");
const asset = `stellar:${"a".repeat(64)}:testnet:USDC:C${"A".repeat(55)}:7`;
const payment = (label: "PAYMENT" | "WITHDRAWAL" | "REQUEST_AMOUNT", more: object) => names.fact({
  label, assetId: asset, person: me, source: "LEDGER", readAt: "2026-12-25T10:00:00Z", ledger: null,
  value: { kind: "MONEY", atoms: "400000000" }, ...more,
} as Unnamed).ref;
/** Read in the same turn, and named by no block of the answer. */
payment("PAYMENT", { state: "OK" });
payment("WITHDRAWAL", { state: "OK" });
const older = {
  PAYMENT: payment("PAYMENT", { state: "UNFINISHED", pending: "CANCELLED", readAt: "2026-12-20T10:00:00Z" }),
  WITHDRAWAL: payment("WITHDRAWAL", { state: "UNFINISHED", pending: "FAILED", readAt: "2026-12-20T10:00:00Z" }),
};
const context = names.checkContext("GROUP", "user-a");
const passes = (line: string, refs: string[]) =>
  checkAnswer({ outcome: "ANSWER", ask: "NOTHING", blocks: [{ kind: "OURS", line, refs }], unknown: [], buttons: [] }, context).ok;

describe("a sentence of ours", () => {
  it("is shown beside an identifiable record it is true of, when nothing matching is done or unknown", () => {
    const alone = createTurnNames(newTurnSalt());
    const person = alone.person("user-a");
    const only = alone.fact({ label: "PAYMENT", assetId: asset, person, source: "LEDGER", readAt: "2026-12-25T10:00:00Z", ledger: null,
      state: "UNFINISHED", pending: "CANCELLED", value: { kind: "MONEY", atoms: "10000000" } } as Unnamed).ref;
    expect(checkAnswer({ outcome: "ANSWER", ask: "NOTHING", blocks: [{ kind: "OURS", line: "WAS_NOT_DONE", refs: [only] }], unknown: [], buttons: [] },
      alone.checkContext("GROUP", "user-a")).ok).toBe(true);
  });
  it("refuses a record sentence when the record lacks who it is to or from", () => {
    const alone = createTurnNames(newTurnSalt());
    const noPerson = alone.fact({ label: "PAYMENT", assetId: asset, person: null, source: "LEDGER", readAt: "2026-12-25T10:00:00Z", ledger: null,
      state: "UNFINISHED", pending: "CANCELLED", value: { kind: "MONEY", atoms: "10000000" } } as Unnamed).ref;
    expect(checkAnswer({ outcome: "ANSWER", ask: "NOTHING", blocks: [{ kind: "OURS", line: "WAS_NOT_DONE", refs: [noPerson] }], unknown: [], buttons: [] },
      alone.checkContext("GROUP", "user-a")).ok).toBe(false);
  });
  it.each(["PAYMENT", "WITHDRAWAL"] as const)("does not say 'This was not done' of an old %s while a done one was read too", (label) => {
    expect(passes("WAS_NOT_DONE", [older[label]])).toBe(false);
  });
  it("refuses 'This was not done' when a matching record is unknown or still in flight", () => {
    const unknownSet = createTurnNames(newTurnSalt());
    const who = unknownSet.person("user-a");
    const oldCancelled = unknownSet.fact({ label: "PAYMENT", assetId: asset, person: who, source: "LEDGER", readAt: "2026-12-20T10:00:00Z", ledger: null,
      state: "UNFINISHED", pending: "CANCELLED", value: { kind: "MONEY", atoms: "400000000" } } as Unnamed).ref;
    unknownSet.fact({ label: "PAYMENT", assetId: asset, person: who, source: "LEDGER", readAt: "2026-12-25T10:00:00Z", ledger: null,
      state: "UNKNOWN", value: null } as Unnamed);
    expect(checkAnswer({ outcome: "ANSWER", ask: "NOTHING", blocks: [{ kind: "OURS", line: "WAS_NOT_DONE", refs: [oldCancelled] }], unknown: [], buttons: [] },
      unknownSet.checkContext("GROUP", "user-a")).ok).toBe(false);

    const flightSet = createTurnNames(newTurnSalt());
    const who2 = flightSet.person("user-a");
    const oldCancelled2 = flightSet.fact({ label: "PAYMENT", assetId: asset, person: who2, source: "LEDGER", readAt: "2026-12-20T10:00:00Z", ledger: null,
      state: "UNFINISHED", pending: "CANCELLED", value: { kind: "MONEY", atoms: "400000000" } } as Unnamed).ref;
    flightSet.fact({ label: "PAYMENT", assetId: asset, person: who2, source: "LEDGER", readAt: "2026-12-25T10:00:00Z", ledger: null,
      state: "UNFINISHED", pending: "UNCONFIRMED", value: { kind: "MONEY", atoms: "400000000" } } as Unnamed);
    expect(checkAnswer({ outcome: "ANSWER", ask: "NOTHING", blocks: [{ kind: "OURS", line: "WAS_NOT_DONE", refs: [oldCancelled2] }], unknown: [], buttons: [] },
      flightSet.checkContext("GROUP", "user-a")).ok).toBe(false);
  });
  it.each(["NOT_CONFIRMED_DO_NOT_RESEND", "WAITS_FOR_SIGNATURE", "SIGNED_NOT_SENT"] as const)(
    "refuses %s when a matching payment is already done", (line) => {
      const pending = line === "NOT_CONFIRMED_DO_NOT_RESEND" ? "UNCONFIRMED" : line === "WAITS_FOR_SIGNATURE" ? "SIGNATURE" : "NOT_SENT";
      const set = createTurnNames(newTurnSalt());
      const who = set.person("user-a");
      const old = set.fact({ label: "PAYMENT", assetId: asset, person: who, source: "LEDGER", readAt: "2026-12-20T10:00:00Z", ledger: null,
        state: "UNFINISHED", pending, value: { kind: "MONEY", atoms: "400000000" } } as Unnamed).ref;
      set.fact({ label: "PAYMENT", assetId: asset, person: who, source: "LEDGER", readAt: "2026-12-25T10:00:00Z", ledger: null,
        state: "OK", value: { kind: "MONEY", atoms: "400000000" } } as Unnamed);
      expect(checkAnswer({ outcome: "ANSWER", ask: "NOTHING", blocks: [{ kind: "OURS", line, refs: [old] }], unknown: [], buttons: [] },
        set.checkContext("GROUP", "user-a")).ok).toBe(false);
    });
  it("refuses 'was not done' and 'do not send it again' beside a receipt that says it in words", () => {
    for (const [line, pending] of [["WAS_NOT_DONE", "CANCELLED"], ["NOT_CONFIRMED_DO_NOT_RESEND", "UNCONFIRMED"]] as const) {
      const set = createTurnNames(newTurnSalt());
      const who = set.person("user-b");
      const open = set.fact({ label: "PAYMENT", assetId: asset, person: who, source: "RECORDS", readAt: "2026-12-25T10:00:00Z", ledger: null,
        state: "UNFINISHED", pending, value: { kind: "MONEY", atoms: "50000000" } } as Unnamed).ref;
      set.fact({ label: "PAYMENT", assetId: null, person: who, source: "LEDGER", readAt: "2026-12-25T10:00:05Z", ledger: 7,
        state: "OK", value: { kind: "WORDS", words: "you sent 5 USDC" } } as Unnamed);
      expect(checkAnswer({ outcome: "ANSWER", ask: "NOTHING", blocks: [{ kind: "OURS", line, refs: [open] }], unknown: [], buttons: [] },
        set.checkContext("GROUP", "user-a")).ok, line).toBe(false);
    }
  });
  it("allows WAS_NOT_DONE when the done payment is a different amount or counterpart", () => {
    const set = createTurnNames(newTurnSalt());
    const a = set.person("user-a");
    const b = set.person("user-b");
    const old = set.fact({ label: "PAYMENT", assetId: asset, person: a, source: "LEDGER", readAt: "2026-12-20T10:00:00Z", ledger: null,
      state: "UNFINISHED", pending: "CANCELLED", value: { kind: "MONEY", atoms: "50000000" } } as Unnamed).ref;
    set.fact({ label: "PAYMENT", assetId: asset, person: b, source: "LEDGER", readAt: "2026-12-25T10:00:00Z", ledger: null,
      state: "OK", value: { kind: "MONEY", atoms: "90000000" } } as Unnamed);
    expect(checkAnswer({ outcome: "ANSWER", ask: "NOTHING", blocks: [{ kind: "OURS", line: "WAS_NOT_DONE", refs: [old] }], unknown: [], buttons: [] },
      set.checkContext("GROUP", "user-a")).ok).toBe(true);
  });
});
