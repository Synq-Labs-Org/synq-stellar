// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { fundingStatusSchema, type VaultView } from "@sync-stellar/schemas";
import { FundingProgress } from "../src/views/Funding.tsx";
import { VaultFigures } from "../src/views/Vault.tsx";
import { GROUP, HASH } from "./helpers.ts";

afterEach(cleanup);

const vault = (over: Partial<NonNullable<VaultView["confirmed"]>> = {}, quality: VaultView["quality"] = "OK"): VaultView => ({
  groupId: GROUP, quality, evidence: "TESTNET_READ", pending: [],
  confirmed: { navAtoms: "2500000000", liquidAtoms: "1250000000", reservedExitAtoms: "200000000", totalShares: "100", myShares: "40",
    myLockedShares: "0", ledger: 1, observedAt: "2026-12-23T10:00:00.000Z", ...over },
});

describe("the money bar", () => {
  it("splits the pool into free cash, cash set aside and the rest, in proportion", () => {
    const { container } = render(<VaultFigures vault={vault()} />);
    expect(screen.getByRole("img").getAttribute("aria-label")).toBe("Free cash 42 percent, Set aside for exits 8 percent, Lent and invested, less any debt 50 percent");
    expect([...container.querySelectorAll<HTMLElement>(".money-bar span")].map((s) => s.style.flexGrow)).toEqual(["420000", "80000", "500000"]);
  });

  it.each([
    ["the pool's value is unknown", vault({ navAtoms: null })],
    ["the data cannot be relied on", vault({}, "STALE")],
    ["more is reserved than held", vault({ reservedExitAtoms: "1300000000" })],
    ["more cash is held than the pool is worth", vault({ liquidAtoms: "2600000000" })],
  ])("is not drawn when %s", (_, view) => {
    render(<VaultFigures vault={view} />);
    expect(screen.queryByRole("img")).toBeNull();
  });
});

describe("deposit steps", () => {
  const funding = (state: string, flags: string[] = []) => fundingStatusSchema.parse({ intentId: HASH, groupId: GROUP, route: "CCTP", flags, state,
    funded: false, sourceTxHash: null, destinationTxHash: null, updatedAt: "2026-12-23T10:00:00.000Z" });
  const steps = () => screen.queryAllByRole("listitem").map((li) => li.textContent);

  it("marks only what has been reached, and says not to send again", () => {
    render(<FundingProgress funding={funding("ATTESTED")} />);
    expect(steps()).toEqual(["Left the other chain: done", "Approved by Circle: done", "Arriving on Stellar: not yet", "Shares credited: not yet"]);
    expect(screen.getByText("Do not send it again. It is not in the pool until shares are credited.")).toBeTruthy();
  });

  it("says which one step the deposit is on", () => {
    render(<FundingProgress funding={funding("ATTESTED")} />);
    const current = screen.getAllByRole("listitem").filter((li) => li.getAttribute("aria-current") === "step");
    expect(current.map((li) => li.textContent)).toEqual(["Arriving on Stellar: not yet"]);
  });

  it("draws no steps for a flagged deposit", () => {
    render(<FundingProgress funding={funding("ATTESTING", ["UNKNOWN"])} />);
    expect(steps()).toEqual([]);
  });
});
