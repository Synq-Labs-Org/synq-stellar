// LOCAL_UNIT: fixture compositions and amounts, fed from the DeFindex plugin into the risk graph. The pool address is
// the real testnet one only so that the two routes visibly name the same contract. Nothing is read from a network.
import { describe, expect, it } from "vitest";
import { POOL, exposureReports, poolReport, type Composition, type PoolFacts } from "../../../plugins/defindex/src/index.ts";
import { buildGraph, concentration, entityKey } from "../../../packages/risk-graph/src/index.ts";

const pool: PoolFacts = { address: POOL.address, wasmHash: POOL.wasmHash, oracle: "oracle", admin: "pool-admin" };
const composition = (idle: bigint, invested: bigint): Composition => ({
  venue: { address: "venue", wasmHash: "venue-code" },
  assetIssuer: "issuer",
  externalVault: {
    address: "external", wasmHash: "external-code", admins: ["manager"],
    holdings: { idle, strategies: [{ address: "strategy", wasmHash: "strategy-code", invested, pool: POOL.address, keeper: "manager" }] },
  },
});
const key = entityKey({ kind: "POOL", id: POOL.address });
// NAV 100: 40 supplied to the pool directly, 30 held through the DeFindex venue, 30 idle.
const holdings = [{ node: POOL.address, value: 40_000_000n }, { node: "venue", value: 30_000_000n }];

describe("P09-T05 one Blend pool reached two ways is one counterparty", () => {
  it("counts 40% direct and 30% through DeFindex as 70% of the pool, and each value once", () => {
    const graph = buildGraph(exposureReports(composition(0n, 1_000n), [pool]));
    const out = concentration(graph, holdings);
    expect(out.byEntity.get(key)).toBe(70_000_000n);
    expect(out.byEntity.get("PROTOCOL:blend")).toBe(70_000_000n);
    expect(out.byEntity.get("PROTOCOL:defindex")).toBe(30_000_000n);
    expect([...out.byEntity.keys()].filter((k) => k.startsWith("POOL:"))).toEqual([key]);
    expect(out.unknown).toBe(0n);
  });

  it("counts only the invested part against the pool", () => {
    const graph = buildGraph(exposureReports(composition(500n, 500n), [pool]));
    expect(concentration(graph, holdings).byEntity.get(key)).toBe(55_000_000n);
  });

  it("accepts the pool report from its own plugin instead", () => {
    const graph = buildGraph([...exposureReports(composition(0n, 1_000n), []), poolReport(pool, "issuer")]);
    expect(concentration(graph, holdings).byEntity.get(key)).toBe(70_000_000n);
  });

  it("reports the whole DeFindex position as unknown when its holdings cannot be read", () => {
    const c = composition(0n, 1_000n);
    const graph = buildGraph(exposureReports({ ...c, externalVault: { ...c.externalVault, holdings: null } }, [pool]));
    expect(concentration(graph, holdings).unknown).toBe(30_000_000n);
  });
});
