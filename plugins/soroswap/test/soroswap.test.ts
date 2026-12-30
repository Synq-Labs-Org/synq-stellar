/** LOCAL_UNIT: quote, order bounds and exposure report over fixture reserves and rates. */
import { describe, expect, it } from "vitest";
import { buildGraph } from "../../../packages/risk-graph/src/index.ts";
import {
  MANIFEST, OFFICIAL_ROUTE, XLM, buildOrder, checkDivergence, enterFloor, exitFloor, exposureReports, quote, ticketFields, valueOf,
  venueRequest, type OracleRate, type Pool,
} from "../src/index.ts";

const UNIT = 10_000_000n;
/** 1 XLM = 0.25 USDC. */
const rate: OracleRate = { num: 1n, den: 4n, rounds: [], ledgerTime: 1000n };
const pool: Pool = { reserveBase: 1_000_000n * UNIT, reserveReceipt: 4_000_000n * UNIT, ledger: 7 };
const bounds = { maxSlippageBps: 50, maxImpactBps: 100, maxAmount: 100n * UNIT, deadline: 1100n, now: 1010n };

describe("soroswap quote", () => {
  it("floors exactly as the venue does", () => {
    expect(valueOf(7n, rate)).toBe(1n);
    expect(enterFloor(100n * UNIT, rate, 100n)).toBe(396n * UNIT);
    expect(exitFloor(400n * UNIT, rate, 100n)).toBe(99n * UNIT);
    expect(() => checkDivergence(rate, { num: 103n, den: 400n }, 200n)).toThrow("ORACLE_DIVERGENCE");
    expect(() => checkDivergence(rate, { num: 101n, den: 400n }, 200n)).not.toThrow();
  });

  it("reports impact against the oracle and bounds the order", () => {
    const q = quote(OFFICIAL_ROUTE, pool, rate, "ENTER", 100n * UNIT);
    expect(q.executable).toBe(true);
    expect(q.impactVsOracleBps).toBe(30n);
    const order = buildOrder("CVENUE", OFFICIAL_ROUTE, q, bounds);
    expect(order.minOut >= q.venueMinOut).toBe(true);
    expect(order.minEffect).toBe(order.minOut / 4n);
    expect(ticketFields(order)).toMatchObject({ action: 64, pool: "CVENUE", asset: OFFICIAL_ROUTE.base, amount: 100n * UNIT });
    const sell = buildOrder("CVENUE", OFFICIAL_ROUTE, quote(OFFICIAL_ROUTE, pool, rate, "EXIT", 400n * UNIT), bounds);
    expect(sell).toMatchObject({ actionBit: 128, amount: 100n * UNIT, venueAmount: 400n * UNIT });
    expect(sell.minEffect).toBe(sell.minOut);
  });

  it("refuses an off-oracle pool, a stale quote, too much impact and an amount over the cap", () => {
    const skewed = quote(OFFICIAL_ROUTE, { ...pool, reserveReceipt: 1_000_000n * UNIT }, rate, "ENTER", 100n * UNIT);
    expect(skewed.executable).toBe(false);
    expect(() => buildOrder("CVENUE", OFFICIAL_ROUTE, skewed, bounds)).toThrow("PRICE_OFF_ORACLE");
    const q = quote(OFFICIAL_ROUTE, pool, rate, "ENTER", 100n * UNIT);
    expect(() => buildOrder("CVENUE", OFFICIAL_ROUTE, q, { ...bounds, now: 1061n })).toThrow("STALE_QUOTE");
    expect(() => buildOrder("CVENUE", OFFICIAL_ROUTE, q, { ...bounds, now: 1100n })).toThrow("EXPIRED");
    expect(() => buildOrder("CVENUE", OFFICIAL_ROUTE, q, { ...bounds, maxImpactBps: 29 })).toThrow("PRICE_IMPACT");
    expect(() => buildOrder("CVENUE", OFFICIAL_ROUTE, q, { ...bounds, maxAmount: UNIT })).toThrow("OVER_CAP");
  });

  it("authorizes one transfer of the input and nothing else", () => {
    const owner = "GAPBOWA3Q5O4PRNVXL4AS76UEJ7GFJ7C7KOGQGLFZTPAKELAZWJDG6TA";
    const venue = "CD4TEVEAIMPBAM5ZRRQNZXOKPQKZ6EUOBB2VEAJWB6ECHCPMMMX3TY52";
    const sell = venueRequest(owner, venue, OFFICIAL_ROUTE, "EXIT", 5n);
    expect(sell.call.fn).toBe("exit");
    expect(sell.auth[0]!.invocation.sub).toHaveLength(1);
    expect(sell.auth[0]!.invocation.sub![0]).toMatchObject({ contract: XLM, fn: "transfer" });
  });

  it("reports a look-through exposure the risk graph accepts", () => {
    const reports = exposureReports({ address: "CVENUE", wasmHash: "ab" }, OFFICIAL_ROUTE);
    expect(() => buildGraph(reports)).not.toThrow();
    expect(reports[0]!.underlying).toEqual([{ node: XLM, shareBps: 10_000 }]);
    expect(reports[0]!.dependencies.filter((d) => d.kind === "ORACLE")).toHaveLength(2);
    expect(reports[0]!.dependencies.filter((d) => d.kind === "ASSET_ISSUER")).toHaveLength(1);
    // XLM is native: no issuer to depend on.
    expect(reports[1]!.dependencies.some((d) => d.kind === "ASSET_ISSUER")).toBe(false);
    expect(MANIFEST.actions).toEqual(["ENTER", "EXIT"]);
  });
});
