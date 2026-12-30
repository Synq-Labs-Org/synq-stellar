/** A paid delivery is accepted only if what was asked for is usable, not merely listed. */
import { describe, expect, it } from "vitest";
import { buildSnapshot, serializeSnapshot, type Observation } from "../../packages/intelligence/src/index.ts";
import { inspectContent, OBSERVATIONS_SCHEMA } from "../../packages/research-purse/src/content.ts";

const NETWORK = "a".repeat(64);
const NOW = 1_800_000_000n;
const price = (over: Partial<Observation> = {}): Observation => ({
  id: "price:USDC/USD", kind: "PRICE", source: "FIXTURE", contract: "C".repeat(56), wasmHash: "b".repeat(64), unit: "USD", decimals: 7,
  value: 10_000_000n, feedTime: NOW - 30n, observedAt: NOW - 10n, ledger: 5, digest: "c".repeat(64), quality: "OK", ...over,
});
function deliver(observations: Observation[], id = "price:USDC/USD", kind: Observation["kind"] = "PRICE") {
  const snapshot = buildSnapshot({ networkId: NETWORK, required: [id], observations }, { maxLedgerSpread: 1 });
  const body = { schema: OBSERVATIONS_SCHEMA, developerRun: false, snapshot: serializeSnapshot(snapshot), snapshotHash: snapshot.hash };
  return inspectContent(Buffer.from(JSON.stringify(body)), "application/json", { networkId: NETWORK, requiredIds: [id], kinds: { [id]: kind }, maxAge: 900n, now: NOW });
}

describe("a required observation", () => {
  it("is accepted when it has a value of good quality, or is a contract's identity", () => {
    expect(deliver([price()]).status).toBe("ACCEPTED");
    const pool = price({ id: "contract:pool", kind: "CONTRACT", value: null, feedTime: null, unit: "none", decimals: 0 });
    expect(deliver([pool], "contract:pool", "CONTRACT").status).toBe("ACCEPTED");
    expect(deliver([price({ feedTime: NOW - 900n, observedAt: NOW + 60n })]).status).toBe("ACCEPTED");
  });

  it("does not count a price relabelled as a contract, in the delivery or in the snapshot's coverage", () => {
    const relabelled = price({ kind: "CONTRACT", value: null, unit: "none", decimals: 0 });
    expect(deliver([relabelled])).toMatchObject({ status: "QUARANTINED", reason: "INCOMPLETE" });
    const snapshot = buildSnapshot({ networkId: NETWORK, required: [relabelled.id], observations: [relabelled] }, { maxLedgerSpread: 1 });
    expect(snapshot.coverage.missing).toEqual([relabelled.id]);
    // A contract id the buyer did not call a contract is not one either.
    expect(deliver([price({ id: "contract:pool", kind: "CONTRACT", value: null })], "contract:pool").status).toBe("QUARANTINED");
  });

  it.each([
    ["no value", { value: null }], ["MISSING", { quality: "MISSING", value: null }], ["STALE", { quality: "STALE" }],
    ["INVALID", { quality: "INVALID" }], ["DIVERGENT", { quality: "DIVERGENT" }],
    ["a value of zero", { value: 0n }], ["a negative value", { value: -1n }], ["no feed time", { feedTime: null }],
    ["a feed time past the age limit", { feedTime: NOW - 901n }], ["a reading from 1970", { feedTime: 1n, observedAt: 1n }],
    ["an old reading", { observedAt: NOW - 901n }], ["a feed time in the future", { feedTime: NOW + 61n }],
    ["a reading in the future", { observedAt: NOW + 61n }], ["another kind", { kind: "RATE" }],
  ] as const)("is quarantined with %s", (_name, over) => {
    expect(deliver([price(over)])).toMatchObject({ status: "QUARANTINED", reason: "INCOMPLETE" });
  });

  it("is quarantined when the buyer stated no kind for it, and aged by the real clock when none is given", () => {
    const snapshot = buildSnapshot({ networkId: NETWORK, required: ["price:USDC/USD"], observations: [price()] }, { maxLedgerSpread: 1 });
    const body = Buffer.from(JSON.stringify({ schema: OBSERVATIONS_SCHEMA, developerRun: false, snapshot: serializeSnapshot(snapshot), snapshotHash: snapshot.hash }));
    const expected = { networkId: NETWORK, requiredIds: ["price:USDC/USD"], maxAge: 900n };
    expect(inspectContent(body, "application/json", { ...expected, kinds: {}, now: NOW }).status).toBe("QUARANTINED");
    const late = BigInt(Math.floor(Date.now() / 1000)) > NOW + 900n || BigInt(Math.floor(Date.now() / 1000)) < NOW - 60n;
    expect(inspectContent(body, "application/json", { ...expected, kinds: { "price:USDC/USD": "PRICE" } }).status).toBe(late ? "QUARANTINED" : "ACCEPTED");
  });

  it("quarantines oversized bodies, ignores inherited prototype keys, and accepts uppercase JSON media type", () => {
    const big = Buffer.alloc(128_001, 0x20);
    expect(inspectContent(big, "application/json", { networkId: NETWORK, requiredIds: [], kinds: {}, maxAge: 900n, now: NOW }))
      .toMatchObject({ status: "QUARANTINED", reason: "TOO_LARGE" });
    expect(deliver([price({ id: "toString", kind: "CONTRACT", value: null, unit: "none", decimals: 0 })], "toString", undefined as never))
      .toMatchObject({ status: "QUARANTINED", reason: "INCOMPLETE" });
    const snapshot = buildSnapshot({ networkId: NETWORK, required: ["price:USDC/USD"], observations: [price()] }, { maxLedgerSpread: 1 });
    const body = Buffer.from(JSON.stringify({ schema: OBSERVATIONS_SCHEMA, developerRun: false, snapshot: serializeSnapshot(snapshot), snapshotHash: snapshot.hash }));
    expect(inspectContent(body, "Application/JSON; charset=utf-8", { networkId: NETWORK, requiredIds: ["price:USDC/USD"], kinds: { "price:USDC/USD": "PRICE" }, maxAge: 900n, now: NOW }).status).toBe("ACCEPTED");
  });
});
