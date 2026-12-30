// @vitest-environment jsdom
/** LOCAL_UNIT. The build's group code pins, and the words kept outside the group's page. */
import { releasedAssetGroups, TESTNET_ASSET_GROUPS } from "@sync-stellar/schemas";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { GROUP_WASM_PINS as LEDGER_GROUP_WASM_PINS } from "../../../packages/ledger/src/groups.ts";
import { assetPins } from "../src/lib/asset-groups-check.ts";
import { rememberAssetGroup, useAssetKind } from "../src/lib/asset-groups-known.ts";
import { GROUP_WASM_PINS } from "../src/lib/pins.ts";

describe("the pinned group code", () => {
  it("is exactly the released one, and nothing while a hash is missing", () => {
    const released = releasedAssetGroups();
    expect(assetPins()).toEqual(released && { vaultCode: released.vault, mandateCode: released.mandate, authorityCode: released.authority });
    const full = { mandateWasmHash: "a1".repeat(32), authorityWasmHash: "a2".repeat(32), vaultWasmHash: "a3".repeat(32) };
    expect(releasedAssetGroups(full)).toEqual({ mandate: full.mandateWasmHash, authority: full.authorityWasmHash, vault: full.vaultWasmHash });
    for (const key of Object.keys(full)) expect(releasedAssetGroups({ ...full, [key]: "" })).toBeNull();
    expect(Object.keys(TESTNET_ASSET_GROUPS)).toEqual(Object.keys(full));
  });

  it("matches GROUP_WASM_PINS in packages/ledger/src/groups.ts", () => {
    expect(GROUP_WASM_PINS).toEqual(LEDGER_GROUP_WASM_PINS);
  });
});

describe("the buttons outside the group's page", () => {
  it("learn of the group's kind as soon as it has been read", () => {
    const { result } = renderHook(() => useAssetKind("g1"));
    expect(result.current).toBe(false);
    act(() => rememberAssetGroup("g1"));
    expect(result.current).toBe(true);
  });
});
