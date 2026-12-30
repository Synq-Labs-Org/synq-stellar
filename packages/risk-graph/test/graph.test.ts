// LOCAL_UNIT: synthetic reports, never live.
import { describe, expect, it } from "vitest";
import { buildGraph, concentration, entityKey, type ExposureReport } from "../src/index.ts";

const pool: ExposureReport = {
  node: "BLEND_POOL", kind: "POOL", underlying: [],
  dependencies: [{ kind: "PROTOCOL", id: "blend" }, { kind: "ORACLE", id: "o1" }, { kind: "ASSET_ISSUER", id: "i1" }],
};
const dfx: ExposureReport = {
  node: "DFX", kind: "WRAPPER", underlying: [{ node: "BLEND_POOL", shareBps: 10_000 }],
  dependencies: [{ kind: "PROTOCOL", id: "defindex" }],
};

describe("P09-T05 hidden exposure", () => {
  it("counts the pool once across direct, DeFindex and yield-token holdings", () => {
    const pt: ExposureReport = { node: "PT", kind: "MARKET", underlying: [{ node: "DFX", shareBps: 10_000 }], dependencies: [] };
    const out = concentration(buildGraph([pool, dfx, pt]), [
      { node: "BLEND_POOL", value: 40n }, { node: "DFX", value: 30n }, { node: "PT", value: 10n },
    ]);
    for (const key of ["POOL:BLEND_POOL", "PROTOCOL:blend", "ORACLE:o1", "ASSET_ISSUER:i1"]) expect(out.byEntity.get(key)).toBe(80n);
    expect(out.byEntity.get("PROTOCOL:defindex")).toBe(40n);
    expect(out.unknown).toBe(0n);
  });

  it("40 direct and 30 wrapped is 70 of one counterparty", () => {
    const out = concentration(buildGraph([dfx, pool]), [{ node: "BLEND_POOL", value: 40n }, { node: "DFX", value: 30n }]);
    expect(out.byEntity.get("POOL:BLEND_POOL")).toBe(70n);
  });

  it("does not count an entity twice when two paths of one holding reach it", () => {
    const other: ExposureReport = { ...pool, node: "POOL_B" };
    const split: ExposureReport = {
      node: "SPLIT", kind: "WRAPPER", dependencies: [{ kind: "ORACLE", id: "o1" }],
      underlying: [{ node: "BLEND_POOL", shareBps: 6_000 }, { node: "POOL_B", shareBps: 4_000 }],
    };
    const out = concentration(buildGraph([pool, other, split]), [{ node: "SPLIT", value: 100n }]);
    expect(out.byEntity.get("ORACLE:o1")).toBe(100n);
    expect(out.byEntity.get("PROTOCOL:blend")).toBe(100n);
    expect(out.byEntity.get("POOL:BLEND_POOL")).toBe(60n);
  });

  it("keeps unread composition visible", () => {
    const blind: ExposureReport = { ...dfx, underlying: null };
    expect(concentration(buildGraph([blind]), [{ node: "DFX", value: 50n }]).unknown).toBe(50n);
    const dangling = concentration(buildGraph([dfx]), [{ node: "DFX", value: 50n }]);
    expect(dangling.unknown).toBe(50n);
    expect(dangling.byEntity.get("POOL:BLEND_POOL")).toBe(50n);
  });

  it("refuses cycles, duplicates and shares over the whole", () => {
    const back: ExposureReport = { ...pool, underlying: [{ node: "DFX", shareBps: 1 }] };
    expect(() => buildGraph([back, dfx])).toThrow("EXPOSURE_CYCLE");
    expect(() => buildGraph([pool, pool])).toThrow("EXPOSURE_DUPLICATE_NODE");
    expect(() => buildGraph([{ ...dfx, underlying: [{ node: "a", shareBps: 6_000 }, { node: "b", shareBps: 5_000 }] }]))
      .toThrow("EXPOSURE_INVALID");
    expect(entityKey({ kind: "ORACLE", id: "o1" })).toBe("ORACLE:o1");
  });
});
