// @vitest-environment jsdom
/** What the rules screens hand to the approval sheet, for a member the group knows by a private address. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useRulesActions, type RulesInput } from "../src/views/asset-groups/useRulesActions.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("new rules after a member switched to a private address", () => {
  it("name the address the group knows them by now, and count as a change", () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    const input = {
      where: { groupId: "g", group: { mode: "XLM_ONLY", founders: [] }, member: "GBEN" },
      people: [{ userId: "maya", displayName: "Maya", smartAccount: "GNEW" }, { userId: "ben", displayName: "Ben", smartAccount: "GBEN" }],
      terms: { active: { members: [{ userId: "maya", address: "CMAYA" }, { userId: "ben", address: "GBEN" }] }, proposal: null },
      holders: null, names: () => "A", now: 0, onChanged: () => {},
    } as unknown as RulesInput;
    const { result } = renderHook(() => useRulesActions(input));
    expect(result.current.editMembers?.map((m) => m.address)).toEqual(["GNEW", "GBEN"]);
    expect(result.current.moved).toBe(true);
    expect(result.current.named("CMAYA")).toMatch(/^Maya's old address /);
    expect(result.current.named("GNEW")).toBe("Maya");
  });
});

describe("a rules approval", () => {
  it("carries the request a private member signs, or they cannot sign it at all", () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    const input = {
      where: { groupId: "g", group: { mode: "XLM_ONLY", founders: [] }, member: "G" }, people: [], terms: null, holders: null,
      names: () => "A", now: 0, onChanged: () => {},
    } as unknown as RulesInput;
    const { result } = renderHook(() => useRulesActions(input));
    act(() => result.current.pause());
    expect(result.current.approval?.privately).toEqual({ action: "pause" });
    act(() => result.current.revokeAgent());
    expect(result.current.approval?.privately).toEqual({ action: "revokeAgent" });
  });
});
