// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { fundingStatusSchema, TRANSACTION_STATES, transactionSchema, type FundingStatus, type Transaction } from "@sync-stellar/schemas";
import { formatAtoms, parseDecimal } from "../src/lib/amount.ts";
import { fundingStatus, transactionStatus, type Status } from "../src/lib/status.ts";
import { Failure, TransactionLine } from "../src/ui/components.tsx";
import { ApiFailure } from "../src/lib/api.ts";
import { FundingProgress } from "../src/views/Funding.tsx";
import { VaultFigures } from "../src/views/Vault.tsx";
import { GROUP, HASH, TX } from "./helpers.ts";

afterEach(cleanup);

const EXPECTED: Record<Transaction["state"], Status> = {
  PROPOSED: "pending", VALIDATED: "pending", RESERVED: "pending", SIMULATED: "pending", SIGNED_PERSISTED: "pending",
  SUBMITTED: "submitted", CONFIRMED: "confirmed", RECONCILED: "confirmed", REJECTED: "failed", FAILED: "failed", UNKNOWN: "unknown",
};
const finality = (state: Transaction["state"]) =>
  state === "CONFIRMED" || state === "RECONCILED" ? "CONFIRMED" : state === "REJECTED" || state === "FAILED" ? "FAILED" : state === "UNKNOWN" ? "UNKNOWN" : "PENDING";
const tx = (state: Transaction["state"]): Transaction => transactionSchema.parse({ finality: finality(state), state, txHash: TX, ledger: 5 });

describe("transaction states", () => {
  it.each(TRANSACTION_STATES)("shows %s as its own state", (state) => {
    const { container } = render(<TransactionLine transaction={tx(state)} title="Op" />);
    const expected = EXPECTED[state];
    expect(transactionStatus(tx(state))).toBe(expected);
    expect(container.querySelector("[data-status]")!.getAttribute("data-status")).toBe(expected);
    expect(screen.queryByText("Confirmed") !== null).toBe(expected === "confirmed");
    expect(screen.getByRole("link").getAttribute("href")).toBe(`https://stellar.expert/explorer/testnet/tx/${TX}`);
    expect(screen.getByRole("link").textContent).toContain("testnet");
  });

  it("draws a different ring shape for each of the five states", () => {
    const shapes = (["PROPOSED", "SUBMITTED", "CONFIRMED", "FAILED", "UNKNOWN"] as const).map((state) => {
      const { container } = render(<TransactionLine transaction={tx(state)} title="Op" />);
      const shape = container.querySelector("svg")!.innerHTML;
      cleanup();
      return shape;
    });
    expect(new Set(shapes).size).toBe(5);
  });
});

const base = { intentId: HASH, groupId: GROUP, route: "NATIVE", flags: [], sourceTxHash: TX, destinationTxHash: null, updatedAt: "2026-12-23T10:00:00.000Z" };
const pending = (state: string, flags: string[] = []): FundingStatus => fundingStatusSchema.parse({ ...base, funded: false, state, flags });

describe("funding states", () => {
  it("tells the member when returning their money needs attention", () => {
    render(<FundingProgress funding={fundingStatusSchema.parse({ ...base, route: "REFERENCED", funded: false, state: "READY", flags: [], recoveryNeedsAttention: true })} />);
    expect(screen.getByText(/Recovery needs attention/)).not.toBeNull();
    cleanup();
    render(<FundingProgress funding={pending("READY")} />);
    expect(screen.queryByText(/Recovery needs attention/)).toBeNull();
  });

  it.each(["CREATED", "READY", "SOURCE_SUBMITTED", "SOURCE_CONFIRMED", "ATTESTING", "ATTESTED", "DEST_SUBMITTED", "DEST_CONFIRMED"])(
    "never shows %s as confirmed", (state) => {
      render(<FundingProgress funding={pending(state)} />);
      expect(["pending", "submitted"]).toContain(fundingStatus(pending(state)).status);
      expect(screen.queryByText("Confirmed")).toBeNull();
      expect(screen.queryByText("Credited")).toBeNull();
    });

  it("shows flags over the state", () => {
    expect(fundingStatus(pending("DEST_CONFIRMED", ["UNKNOWN"])).status).toBe("unknown");
    expect(fundingStatus(pending("ATTESTED", ["QUARANTINED"])).status).toBe("unknown");
    expect(fundingStatus(pending("ATTESTING", ["EXPIRED_POST_BURN"])).detail).toContain("do not send again");
    expect(fundingStatus(pending("READY", ["FAILED_PRE_BURN"])).status).toBe("failed");
  });

  it("is confirmed only with a share credit, and does not link a source-chain hash to Stellar", () => {
    const credited = fundingStatusSchema.parse({
      ...base, route: "CCTP", funded: true, state: "CREDITED", creditedAtoms: "15000000", creditedShares: "7", creditTxHash: HASH, creditLedger: 9,
    });
    render(<FundingProgress funding={credited} />);
    expect(screen.getByText("Confirmed")).toBeTruthy();
    expect(screen.getByText("1.5 USDC")).toBeTruthy();
    expect(screen.getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual([`https://stellar.expert/explorer/testnet/tx/${HASH}`]);
    expect(screen.getByText(/source chain testnet/)).toBeTruthy();
  });
});

describe("amounts", () => {
  it("is exact and refuses what it cannot represent", () => {
    expect(parseDecimal("100.0000001", 7)).toBe(1000000001n);
    expect(formatAtoms("170141183460469231731687303715884105727", 7)).toBe("17014118346046923173168730371588.4105727");
    for (const bad of ["1.00000001", "-1", "01", "1e3", "1,5", ""]) expect(parseDecimal(bad, 7)).toBeNull();
  });

  it("shows no balance when nothing confirmed has been read", () => {
    const { container } = render(<VaultFigures vault={{ groupId: GROUP, quality: "MISSING", evidence: "TESTNET_READ", confirmed: null, pending: [tx("SUBMITTED")] }} />);
    expect(screen.getByText(/No balance is shown/)).toBeTruthy();
    expect(container.textContent).not.toContain("USDC");
    expect(screen.getByText("Submitted")).toBeTruthy();
  });
});

describe("a fee nobody can cover", () => {
  it.each(["SPONSOR_BUDGET_EXHAUSTED", "SPONSOR_QUOTA_EXCEEDED"])("does not send anyone to the other coin when the server's allowance is used up: %s", (field) => {
    const { container } = render(<Failure error={new ApiFailure("FEE_UNAVAILABLE", 503, "r1", field)} what="The payment" />);
    expect(container.textContent).toContain("nothing was sent");
    expect(container.textContent).toContain("The other coin would not help");
    expect(container.textContent).not.toContain("Try the other coin");
  });

  it("still offers the other coin where it can help", () => {
    const { container } = render(<Failure error={new ApiFailure("FEE_UNAVAILABLE", 503, "r1", "PRICE_STALE")} what="The payment" />);
    expect(container.textContent).toContain("Try the other coin");
  });
});

describe("a payment to an account that is not created", () => {
  it("says so in words, not as a general refusal", () => {
    const { container } = render(<Failure error={new ApiFailure("PAYMENT_NOT_POSSIBLE", 409, "r1", "RECIPIENT_NOT_ACTIVATED")} what="The payment" />);
    expect(container.textContent).toContain("is not created on Stellar testnet yet");
    expect(container.textContent).not.toContain("cannot be made as it stands");
  });
});
