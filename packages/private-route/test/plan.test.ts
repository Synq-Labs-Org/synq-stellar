import { describe, expect, it } from "vitest";
import { findAddresses, oneTimeKey, plan, seenInHistory, warnings, type Attempt, type Facts, type Journey } from "../src/index.ts";
import { seed } from "./fixtures.ts";

const facts = (over: Partial<Facts> = {}): Facts => ({
  ledger: 100, exists: true, seenBefore: true, spendable: { XLM: 0n, DOLLAR: 0n }, held: 0n, inside: 0n, locked: 0n, ...over,
});
const none = facts({ exists: false, seenBefore: false });
const paid = facts({ spendable: { XLM: 5n, DOLLAR: 0n } });
const inside = facts({ inside: 5n });
const IN: Journey = { direction: "in", coin: "XLM", amount: 5n };
const BACK: Journey = { direction: "back", maxPayIn: { XLM: 3n, DOLLAR: 3n }, payInsPaused: false };
const sent = (step: Attempt["step"], status: Attempt["status"] = "SUCCESS", ledger = 90): Attempt => ({ step, status, hash: step, ledger });
const next = (journey: Journey, f: Facts, journal: Attempt[] | null = []) => plan(journey, f, journal).next;

describe("putting money in", () => {
  it("goes open, fund, enter, done", () => {
    expect(next(IN, none)).toEqual({ kind: "do", step: "open" });
    expect(next(IN, facts(), [sent("open")])).toEqual({ kind: "do", step: "fund", coin: "XLM", amount: 5n });
    expect(next(IN, paid, [sent("open"), sent("fund")])).toEqual({ kind: "do", step: "enter", coin: "XLM", amount: 5n });
    expect(next(IN, inside, [sent("open"), sent("fund"), sent("enter")])).toEqual({ kind: "done" });
  });

  it("adds more for somebody already inside, and does not call that done", () => {
    expect(next(IN, inside)).toEqual({ kind: "do", step: "fund", coin: "XLM", amount: 5n });
    expect(next(IN, inside, null)).toEqual({ kind: "done" });
  });

  it("never sends a step again while its answer is lost, nor once it succeeded", () => {
    for (const step of ["open", "fund", "enter"] as const) {
      expect(next(IN, facts(), [sent(step, "PENDING")])).toEqual({ kind: "look_up", step, hash: step });
    }
    // Paid from the pool, and the address is empty again: not paid twice.
    expect(next(IN, facts(), [sent("fund")])).toEqual({ kind: "stop", reason: "NOTHING_ARRIVED" });
    expect(next(IN, facts(), [sent("fund"), sent("enter")])).toEqual({ kind: "done" });
  });

  it("builds again only what certainly did not happen", () => {
    for (const status of ["FAILED", "EXPIRED"] as const) {
      expect(next(IN, facts(), [sent("fund", status)])).toEqual({ kind: "do", step: "fund", coin: "XLM", amount: 5n });
    }
  });

  it("reads again when the node is behind a send that succeeded", () => {
    expect(next(IN, facts(), [sent("fund", "SUCCESS", 101)])).toEqual({ kind: "read_again" });
  });

  it("uses no closed address again, and pushes nothing forward without the journal", () => {
    expect(next(IN, facts({ exists: false }))).toEqual({ kind: "stop", reason: "ADDRESS_USED" });
    expect(next(IN, paid, null)).toEqual({ kind: "stop", reason: "NO_JOURNAL" });
  });
});

describe("bringing it back", () => {
  it("cancels a queued withdrawal, leaves, pays back in pieces the pool takes, then closes", () => {
    expect(next(BACK, facts({ inside: 5n, locked: 5n }))).toEqual({ kind: "do", step: "cancel_queue" });
    expect(next(BACK, inside)).toEqual({ kind: "do", step: "leave", amount: 5n });
    expect(next(BACK, paid)).toEqual({ kind: "do", step: "return", coin: "XLM", amount: 3n });
    expect(next(BACK, facts({ spendable: { XLM: 2n, DOLLAR: 0n } }), [sent("return")])).toEqual({ kind: "do", step: "return", coin: "XLM", amount: 2n });
    expect(next(BACK, facts())).toEqual({ kind: "do", step: "close" });
    expect(next(BACK, facts({ exists: false }))).toEqual({ kind: "done" });
  });

  it("works from the seed alone", () => {
    expect(next(BACK, inside, null)).toEqual({ kind: "do", step: "leave", amount: 5n });
    expect(next(BACK, paid, null)).toMatchObject({ step: "return" });
  });

  it("says where the money is at every point, and why it cannot move", () => {
    expect(plan(BACK, none, []).where).toEqual([{ place: "private_balance" }]);
    expect(plan(BACK, paid, []).where).toEqual([{ place: "one_time_address", coin: "XLM", amount: 5n }]);
    expect(plan(BACK, facts({ inside: 5n, locked: 2n }), []).where).toEqual([{ place: "inside", units: 3n }, { place: "queued", units: 2n }]);
    expect(next({ ...BACK, payInsPaused: true }, paid)).toEqual({ kind: "stop", reason: "PAY_INS_PAUSED" });
    expect(next(BACK, facts({ held: 10n }))).toEqual({ kind: "stop", reason: "RESERVE_HELD" });
    expect(plan(BACK, facts({ held: 10n }), []).where).toEqual([{ place: "one_time_address", coin: "XLM", amount: 10n }]);
  });
});

describe("finding used addresses from the seed", () => {
  const address = (n: number) => oneTimeKey(seed(n)).publicKey();
  const used = (...numbers: number[]) => async (a: string) => numbers.some((n) => address(n) === a);

  it("walks past gaps up to the limit", async () => {
    expect(await findAddresses(seed, used(), 3)).toEqual({ used: [], next: 0 });
    expect((await findAddresses(seed, used(0, 3, 6), 3)).next).toBe(7);
    expect((await findAddresses(seed, used(0, 4), 3)).next).toBe(1);
  });

  it("never reads a failed answer as unused", async () => {
    await expect(findAddresses(seed, async () => { throw new Error("down"); })).rejects.toThrow("down");
    const answering = (status: number, body: unknown = {}) => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
    expect(await seenInHistory(address(0), "http://history", answering(404))).toBe(false);
    expect(await seenInHistory(address(0), "http://history", answering(200, { _embedded: { records: [{}] } }))).toBe(true);
    await expect(seenInHistory(address(0), "http://history", answering(503))).rejects.toThrow("REQUEST_INVALID");
    await expect(seenInHistory(address(0), "http://history", answering(200, {}))).rejects.toThrow("REQUEST_INVALID");
  });
});

describe("warnings", () => {
  const now = { coin: "XLM" as const, amount: 1000n, time: 10_000 };
  const known = "GKNOWN";

  it("states what a watcher could see", () => {
    expect(warnings({ now, earlier: [{ coin: "XLM", amount: 1005n, time: 9000 }], lastPayIn: 9000, destination: known, known: [known] })).toEqual([
      { kind: "SAME_AMOUNT", amountBefore: 1005n, amountNow: 1000n, secondsApart: 1000 }, { kind: "SOON_AFTER_PAY_IN", secondsApart: 1000 },
      { kind: "KNOWN_ADDRESS", address: known },
    ]);
  });

  it("says nothing for another coin, amount, day or address", () => {
    expect(warnings({ now, earlier: [{ coin: "DOLLAR", amount: 1000n, time: 9000 }, { coin: "XLM", amount: 500n, time: 9000 }], destination: "GOTHER", known: [known] })).toEqual([]);
    expect(warnings({ now: { ...now, time: 200_000 }, earlier: [{ coin: "XLM", amount: 1000n, time: 1 }], lastPayIn: 1, known: [] })).toEqual([]);
  });
});
