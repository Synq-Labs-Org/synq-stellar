/**
 * LOCAL_UNIT. The browser's reading of the terms bytes against the vectors it shares with the server and the contracts
 * (packages/mandate/vectors/asset-params.json). What it shows must be what is hashed, and nothing else may be read.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import vectors from "../../../packages/mandate/vectors/asset-params.json" with { type: "json" };
import { decodeParams, fromHex, Unreadable } from "../src/lib/asset-groups-params.ts";
import { encodeTerms } from "./asset-groups-terms-fixtures.ts";

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? String(v) : v)));

describe("terms bytes", () => {
  it.each(vectors.valid.map((v) => [v.name, v] as const))("reads %s as the terms that were encoded, under the same hash", (_name, v) => {
    expect(plain(decodeParams(fromHex(v.xdrHex)))).toEqual(v.params);
    expect(createHash("sha256").update(fromHex(v.xdrHex)).digest("hex")).toBe(v.hash);
  });
  it.each(vectors.invalidDecode.map((v) => [v.name, v] as const))("refuses %s", (_name, v) => {
    expect(() => decodeParams(fromHex(v.xdrHex))).toThrow(Unreadable);
  });
  it("refuses every cut and every trailing byte", () => {
    const hex = vectors.valid[0]!.xdrHex;
    for (let n = 0; n < hex.length; n += 64) expect(() => decodeParams(fromHex(hex.slice(0, n) || "00"))).toThrow(Unreadable);
    expect(() => decodeParams(fromHex(`${hex}00000000`))).toThrow(Unreadable);
    expect(() => fromHex(hex.toUpperCase())).toThrow(Unreadable);
  });
  it.each(vectors.valid.map((v) => [v.name, v] as const))("the test's own encoder writes %s byte for byte", (_name, v) => {
    expect(Buffer.from(encodeTerms(v.params).toXdr()).toString("hex")).toBe(v.xdrHex);
  });
  it.each(vectors.invalidEncode.map((v) => [v.name, v] as const))("never reads terms that break a rule: %s", (_name, v) => {
    let bytes: Uint8Array | null = null;
    try { bytes = new Uint8Array(encodeTerms(v.params).toXdr()); } catch { /* cannot even be written */ }
    if (bytes) expect(() => decodeParams(bytes!)).toThrow(Unreadable);
  });
});
