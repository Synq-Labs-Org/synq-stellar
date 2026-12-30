// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { percent } from "../../src/lib/amount.ts";
import type { Holding, Holdings as Data } from "../../src/ui/strategies/types.ts";
import { Holdings } from "../../src/views/strategies/Holdings.tsx";
import { Rates } from "../../src/views/strategies/Rates.tsx";
import * as f from "./fixtures.ts";

afterEach(cleanup);
const text = () => document.body.textContent!.replaceAll("\u00a0", " ");
const POOL = "CPOOL";

const holding = (o: Partial<Holding> = {}): Holding => ({
  id: POOL, name: "Blend lending pool", contract: POOL, kind: "VARIABLE", valueAtoms: "1200000000", rateBps: 0.3, maturity: null, fees: null,
  exitNowAtoms: "1200000000", exitNote: "Paid in USDC.", receipt: null, developerLiquidity: false, ...o,
});
const data = (o: Partial<Data> = {}): Data => ({
  idleAtoms: "500000000", totalAtoms: "1400000000", debtAtoms: "300000000", debts: [{ contract: POOL, amountAtoms: "300000000", otherAsset: false }],
  withdrawalsBlocked: false, holdings: [holding()], shared: [], unknownExposureAtoms: "1200000000", ...o,
});
const show = (d: Data) => render(<Holdings resource={f.ready(d)} now={f.NOW} />);

describe("holdings read from the vault", () => {
  it("shows the vault's own total, with debt as owed and never as a holding", () => {
    show(data());
    expect(text()).toContain("Group total140 USDC");
    expect(text()).toContain("Owed, already taken off the total30 USDC");
    expect(screen.getByRole("heading", { name: "Owed to lending pools" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Variable: 120 USDC" })).toBeTruthy();
    expect(text()).toContain("An exit in kind is refused while the vault owes anything.");
  });

  it("gives each held place an orb, and only idle cash a silver one", () => {
    const { container } = show(data({ holdings: [holding(), holding({ id: "COTHER", contract: "COTHER", name: "Another place" })] }));
    const orbs = [...container.querySelectorAll(".holding img")];
    expect(orbs.map((img) => img.getAttribute("alt"))).toEqual(["", "", ""]);
    expect(orbs.map((img) => img.getAttribute("src")!.includes("silver"))).toEqual(orbs.map((img) => img.closest(".holding")!.textContent!.includes("Idle cash")));
    expect(orbs.filter((img) => img.getAttribute("src")!.includes("silver"))).toHaveLength(1);
  });

  it("gives no total when the server has none, even if every row has a figure", () => {
    show(data({ totalAtoms: null }));
    expect(text()).toContain("Group totalNot available");
    expect(text()).not.toContain("Normal withdrawals are blocked");
  });

  it("says withdrawals are blocked only when the vault cannot value itself", () => {
    show(data({ totalAtoms: null, debtAtoms: null, idleAtoms: null, withdrawalsBlocked: true, holdings: [holding({ valueAtoms: null, exitNowAtoms: null })] }));
    expect(text()).toContain("Normal withdrawals are blocked");
    expect(text()).toContain("Idle cashNot available");
    cleanup();
    show(data({ holdings: [holding({ valueAtoms: null })] }));
    expect(text()).not.toContain("Normal withdrawals are blocked");
  });

  it("says so when what is owed cannot be read, and promises no exit in kind", () => {
    show(data({ totalAtoms: null, debtAtoms: null, debts: [], withdrawalsBlocked: true, holdings: [holding({ valueAtoms: null })] }));
    expect(text()).toContain("Owed, already taken off the totalNot available");
    expect(text()).not.toContain("You can still leave in kind");
    cleanup();
    show(data({ debtAtoms: "0", debts: [], withdrawalsBlocked: true, holdings: [holding({ valueAtoms: null })] }));
    expect(text()).toContain("You can still leave in kind");
  });

  it("says a debt in another asset is not priced", () => {
    show(data({ totalAtoms: null, debtAtoms: null, withdrawalsBlocked: true, debts: [{ contract: POOL, amountAtoms: "0", otherAsset: true }] }));
    expect(text()).toContain("another asset, which is not priced");
  });

  it("lists an unrecognised contract under its own heading", () => {
    show(data({ holdings: [holding({ kind: "UNKNOWN", name: "Unrecognised contract" })] }));
    expect(screen.getByRole("heading", { name: "Unrecognised: 120 USDC" })).toBeTruthy();
  });
});

describe("a very small rate", () => {
  it("is not shown as nothing", () => {
    expect(percent(0.3)).toBe("less than 0.01%");
    expect(percent(0)).toBe("0%");
    expect(percent(812)).toBe("8.12%");
    show(data());
    expect(text()).toContain("less than 0.01% a year lately");
    cleanup();
    // 0.003% a year, as the pinned testnet pool paid.
    render(<Rates resource={f.ready([{ id: "blend-usdc", pool: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM", evidence: "TESTNET_READ", developerLiquidity: false, quality: "OK", type: "APR", rateWad: "30000000000000", ledger: 1, observedAt: "2026-12-23T00:00:00.000Z" }])} />);
    expect(text()).toContain("less than 0.01% APR");
  });
});
