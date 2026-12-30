import { describe, expect, it } from "vitest";
import { BOUNDS, routes, withinBounds, type RouteDef } from "../src/index.ts";

describe("the size of a body before it is validated", () => {
  const deep = (levels: number): unknown => (levels ? { a: deep(levels - 1) } : 1);
  it.each([
    ["a long string", { a: "x".repeat(BOUNDS.stringLength + 1) }], ["a long array", { a: Array(BOUNDS.arrayLength + 1).fill(1) }],
    ["many keys", Object.fromEntries(Array.from({ length: BOUNDS.keys + 1 }, (_, i) => [`k${i}`, 1]))],
    ["a long key", { ["k".repeat(65)]: 1 }], ["deep nesting", deep(BOUNDS.depth + 1)],
  ])("refuses %s", (_name, body) => expect(withinBounds(body)).toBe(false));

  it("takes what a payment approval sends", () => {
    expect(withinBounds({ signatures: [{ address: "G", signedEntry: "A".repeat(16_000) }, { address: "C", passkey: { signature: "s" } }] })).toBe(true);
  });

  it("is checked on every payment, request, receipt, notice and card route", () => {
    for (const [name, route] of Object.entries(routes) as [string, RouteDef][]) {
      if (/\/v1\/(payment|receipts|me\/(balances|receive|activation))|\/payment-requests|\/cards$/.test(route.path)) expect([name, route.bounded]).toEqual([name, true]);
    }
  });
});
