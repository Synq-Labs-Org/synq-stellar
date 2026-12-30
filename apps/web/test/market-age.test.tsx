// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { dateTime } from "../src/lib/network.ts";
import { MarketSnapshot } from "../src/views/Vault.tsx";

afterEach(cleanup);
const written = "2026-12-24T10:00:00.000Z";

describe("the age of a price on screen", () => {
  it("says how old the oldest figure is in hours, and when the price was written", () => {
    render(<MarketSnapshot market={{ groupId: "g", snapshotId: null, quality: "OK", ageSeconds: 72_000, rates: [], observations: [
      { source: "Chainlink", pair: "USDC/USD", evidence: "LOCAL_UNIT", developerLiquidity: false, quality: "OK", priceAtoms: "9998000", decimals: 7, ledger: 7,
        observedAt: "2026-12-25T06:00:00.000Z", writtenAt: written },
    ] }} />);
    expect(screen.getByText("oldest figure 20 hours old")).toBeTruthy();
    expect(screen.getByText(`written ${dateTime(written)}, ledger 7`, { exact: false })).toBeTruthy();
  });
});

describe("a pool that was not checked", () => {
  it("is named beside the prices that could be read", () => {
    render(<MarketSnapshot market={{ groupId: "g", snapshotId: null, quality: "MISSING", ageSeconds: 5, observations: [], rates: [
      { id: "blend-usdc", pool: "C", evidence: "LOCAL_UNIT", developerLiquidity: false, quality: "MISSING", reason: "the lending pool could not be read" },
    ] }} />);
    expect(screen.getByText("Not checked: the lending pool could not be read.")).toBeTruthy();
  });
});
