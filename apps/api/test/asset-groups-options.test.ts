/** LOCAL_UNIT. The released contract code is what the server starts groups with, and cannot be replaced once set. */
import { describe, expect, it } from "vitest";
import { assetGroupOptions } from "../src/asset-groups.ts";

const released = { mandate: "a1".repeat(32), authority: "a2".repeat(32), vault: "a3".repeat(32) };
const env = (c: typeof released) => ({ ASSET_GROUP_WASM_HASHES: `mandate=${c.mandate},authority=${c.authority},vault=${c.vault}` });

describe("asset group code", () => {
  it("is the released one without any setting", () => {
    expect(assetGroupOptions({}, released).pins).toEqual(released);
    expect(assetGroupOptions(env(released), released).pins).toEqual(released);
  });
  it("refuses another code than the released one", () => {
    expect(() => assetGroupOptions(env({ ...released, vault: "ff".repeat(32) }), released)).toThrow(/ENV_INVALID/);
  });
  it("comes from the setting only while nothing is released, and is none without it", () => {
    expect(assetGroupOptions(env(released), null).pins).toEqual(released);
    expect(assetGroupOptions({}, null).pins).toBeNull();
  });
});
