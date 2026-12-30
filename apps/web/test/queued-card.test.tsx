// @vitest-environment jsdom
/** LOCAL_UNIT. A queued withdrawal whose amounts are not set yet says what is known about it. */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssetWithdrawals } from "../src/views/asset-groups/Withdrawals.tsx";
import { MEMBER } from "./asset-groups-fixtures.ts";
import { group } from "./asset-groups-screens-kit.tsx";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});
afterEach(cleanup);

type Amounts = Parameters<typeof AssetWithdrawals>[0]["list"][number]["amounts"];
type Row = Parameters<typeof AssetWithdrawals>[0]["list"][number];
function card(amounts: Amounts, over: Partial<Row> = {}) {
  render(<AssetWithdrawals where={{ groupId: group().groupId, group: group(), member: MEMBER }} balances={null} now={0} onChanged={() => {}} list={[{
    requestId: "a".repeat(64), member: MEMBER, mine: true, state: "OPEN", reason: "WAITING_FOR_LIQUIDITY", sharesAtoms: "200000000", minUsdcAtoms: "1", minXlmAtoms: "1",
    deadline: new Date(1e12).toISOString(), setAside: null, txHash: null, updatedAt: new Date(0).toISOString(), amounts, ...over,
  }]} />);
  return document.body.textContent!;
}

describe("a queued withdrawal with amounts not set yet", () => {
  it("says the shares that wait and that the amounts are fixed when paid", () => {
    const text = card([{ asset: "USDC", status: "WAITING", atoms: null }, { asset: "XLM", status: "WAITING", atoms: null }]);
    expect(text).toContain("20 shares, amounts fixed when paid");
    expect(text).not.toContain("amount not known");
  });
  it("keeps what was paid beside the coin that still waits", () => {
    expect(card([{ asset: "USDC", status: "PAID", atoms: "10000000" }, { asset: "XLM", status: "WAITING", atoms: null }])).toContain("1 USDC paid and XLM, fixed when paid");
  });
});

const both: Amounts = [{ asset: "USDC", status: "WAITING", atoms: "960000000" }, { asset: "XLM", status: "WAITING", atoms: "2400000000" }];
const headline = () => document.querySelector(".money-wait-words")!.textContent!;

describe("the line at the head of a withdrawal", () => {
  it("says a waiting amount is about, and the least that will be paid", () => {
    card(both, { minUsdcAtoms: "950000000", minXlmAtoms: "2370000000" });
    expect(headline()).toContain("about 96 USDC and about 240 XLM");
    expect(headline()).toContain("At least 95 USDC and 237 XLM");
  });

  it.each(["CANCELLED", "DROPPED", "CLOSED"] as const)("shows no figure that looks paid for one that is %s", (state) => {
    card(both, { state });
    expect(headline()).toContain("20 shares");
    expect(headline()).not.toMatch(/USDC|XLM/);
  });

  it("keeps what really was paid of a cancelled one", () => {
    card([{ asset: "USDC", status: "PAID", atoms: "10000000" }, { asset: "XLM", status: "WAITING", atoms: "20000000" }], { state: "CANCELLED" });
    expect(headline()).toContain("1 USDC paid");
    expect(headline()).not.toContain("XLM");
  });

  it("never folds away one whose end was not seen", () => {
    card(both, { state: "CLOSED" });
    expect(document.querySelector(".money-earlier")).toBeNull();
    expect(document.body.textContent).toContain("Check the balances");
  });
});

describe("cancelling a withdrawal", () => {
  const ask = (amounts: Amounts) => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    card(amounts);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    return screen.getByRole("dialog").textContent!;
  };

  it("names which request and how much", () => {
    const text = ask(both);
    expect(text).toContain("Which requestaaaaaaaa: 20 shares, waiting for about 96 USDC and about 240 XLM");
    expect(text).toContain("Nothing is paid and your shares stay in the group.");
    expect(text).not.toContain("Already paid");
  });

  it("names what was already paid and what goes back to your shares", () => {
    const text = ask([{ asset: "USDC", status: "PAID", atoms: "960000000" }, { asset: "XLM", status: "WAITING", atoms: "2400000000" }]);
    expect(text).toContain("Already paid to you96 USDC");
    expect(text).toContain("Nothing more is paid. The XLM still waiting goes back to your shares.");
  });
});
