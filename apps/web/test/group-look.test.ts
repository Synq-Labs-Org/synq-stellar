// @vitest-environment jsdom
/** A group's colour follows what it holds; the ledger's set-up counts over what the maker first said. */
import { describe, expect, it } from "vitest";
import { groupLook, knowSetUpMode, rememberGroups } from "../src/lib/group-look.ts";
import { orbLook } from "../src/ui/Orb.tsx";

describe("a group's colour", () => {
  it("comes from its id until it is known what it holds", () => {
    rememberGroups([{ id: "a" }, { id: "b", holds: null }]);
    expect([groupLook("a"), groupLook("b")]).toEqual([orbLook("a"), orbLook("b")]);
  });

  it("is USDC blue, XLM silver or violet for both", () => {
    rememberGroups([{ id: "u", holds: "USDC_ONLY" }, { id: "x", holds: "XLM_ONLY" }, { id: "m", holds: "MIXED" }]);
    expect(["u", "x", "m"].map(groupLook)).toEqual(["abyss", "silver", "violet"]);
  });

  it("is what was set up once that is read, whatever was said before", () => {
    rememberGroups([{ id: "c", holds: "USDC_ONLY" }]);
    knowSetUpMode("c", "MIXED");
    rememberGroups([{ id: "c", holds: "USDC_ONLY" }]);
    expect(groupLook("c")).toBe("violet");
  });
});
