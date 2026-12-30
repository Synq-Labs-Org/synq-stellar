import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as k from "@sync-stellar/kernel";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as m from "../src/index.ts";
import * as f from "./fixtures.ts";

const limits = { maxLedgerSpread: 5 };
const bytes = (input: m.SnapshotInput) => {
  const s = m.buildSnapshot(input, limits);
  return `${m.serializeSnapshot(s)}\n${s.hash}\n${k.canonical(m.decisionSnapshot(s, [f.guard()], 600n, f.NOW, []))}`;
};

describe("market snapshot", () => {
  it("records the ledger range, coverage and quality flags, and is immutable", () => {
    const s = m.buildSnapshot(f.input(), limits);
    expect([s.ledgerFrom, s.ledgerTo, s.coverage.missing, s.qualityFlags]).toEqual([498, 500, [], []]);
    expect(Object.isFrozen(s.observations[0])).toBe(true);
    const partial = m.buildSnapshot({ ...f.input(), required: ["price:EURC/USD"] }, limits);
    expect([partial.coverage.missing, partial.qualityFlags]).toEqual([["price:EURC/USD"], ["PARTIAL_COVERAGE"]]);
  });
  it("serializes bigint as decimal strings", () => {
    expect(m.serializeSnapshot(m.buildSnapshot(f.input(), limits))).toContain('"value":"10000000"');
  });
  it("rejects a ledger spread over the limit, duplicates and conflicting wasm", () => {
    expect(() => m.buildSnapshot(f.input(), { maxLedgerSpread: 1 })).toThrow("SNAPSHOT_LEDGER_SPREAD");
    const twice = { ...f.input(), observations: [f.feed("A"), f.feed("A")] };
    expect(() => m.buildSnapshot(twice, limits)).toThrow("SNAPSHOT_DUPLICATE_OBSERVATION");
    const conflict = { ...f.input(), observations: [f.feed("A"), f.feed("A", { id: "price:X", wasmHash: f.hex("b") })] };
    expect(() => m.buildSnapshot(conflict, limits)).toThrow("SNAPSHOT_WASM_CONFLICT");
  });
  it("yields a decision input the kernel accepts", () => {
    const d = m.decisionSnapshot(m.buildSnapshot(f.input(), limits), [f.guard()], 600n, f.NOW, []);
    expect(d.oracle).toEqual({ code: "OK", maxAge: 120n, maxDevBps: 200, oldestFeedTime: 950n });
    expect(d.pools).toContainEqual({ pool: f.addr("P"), wasmHash: f.hex("2") });
    expect(d.expiresAt).toBe(1_585n);
  });
});

describe("P07-T06 replay", () => {
  it("P07-T06 byte-identical output for any input order", () => {
    const expected = bytes(f.input());
    const { observations, required, networkId } = f.input();
    fc.assert(fc.property(
      fc.shuffledSubarray(observations, { minLength: observations.length }),
      fc.shuffledSubarray(required, { minLength: required.length }),
      (o, r) => bytes({ networkId, required: r, observations: o }) === expected,
    ));
  });
  it("P07-T06 byte-identical output in a separate process", () => {
    const child = fileURLToPath(new URL("./replay-child.ts", import.meta.url));
    const out = execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", child], { encoding: "utf8" });
    expect(out).toBe(bytes(f.input()));
  });
  it("P07-T06 replays stored bytes and refuses altered ones", () => {
    const s = m.buildSnapshot(f.input(), limits);
    const stored = m.serializeSnapshot(s);
    expect(m.replaySnapshot(stored, s.hash)).toEqual(s);
    expect(() => m.replaySnapshot(stored.replace("10010000", "10010001"), s.hash)).toThrow("SNAPSHOT_HASH_MISMATCH");
  });
});
