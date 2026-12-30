// @vitest-environment jsdom
/** LOCAL_UNIT. Giving up a lending pool on the way out: nothing is ticked for the member, and only a stuck pool can be. */
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Leave } from "../src/views/asset-groups/Leave.tsx";
import { partAtoms, StuckPools, type PoolLeg, type PoolState, type ReadPool } from "../src/views/asset-groups/StuckPools.tsx";
import { address, MEMBER, OTHER_CONTRACT, POOL } from "./asset-groups-fixtures.ts";
import { balances, click, exitTree, group, on, OP, operation, posted, page, useScreens, user } from "./asset-groups-screens-kit.tsx";
import { refusal } from "./helpers.ts";
import { json } from "./helpers.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

useScreens();

const dto = () => balances() as never as Parameters<typeof partAtoms>[0];
const pool: PoolLeg = { kind: "Pool", pool: POOL, coin: "USDC" };
const open = async () => {
  await click("More options");
  await click("Give up a stuck part");
};
/** The group's cash nearly all set aside, so that it does not cover the member's part. */
const short = () => {
  const b = balances();
  return { ...b, assets: b.assets.map((a) => (a.asset === "USDC" ? { ...a, reservedExitAtoms: "590000000" } : a)) };
};
const ANYWAY = "It failed, or I want to give up a part anyway";
const boxes = () => screen.queryAllByRole("checkbox") as HTMLInputElement[];
const poolBox = () => screen.queryByRole("checkbox", { name: /in lending pool/ }) as HTMLInputElement | null;

function sheet(poolState?: ReadPool, cash = false) {
  on("GET", /\/exit-preview/, () => json({ sharesAtoms: "50000000", claim: { usdcAtoms: "50000000", xlmAtoms: "200000000" } }));
  const element = (read?: ReadPool) => (
    <Leave where={{ groupId: group().groupId, group: group(), member: MEMBER }} balances={(cash ? dto() : short()) as ReturnType<typeof dto>} holders={null} onClose={() => {}} poolState={read} />
  );
  const view = render(element(poolState));
  return { rerender: (read: ReadPool) => view.rerender(element(read)) };
}

describe("choosing to give a stuck pool up", () => {
  it("ticks nothing, and nothing is named in what is prepared until the member ticks it", async () => {
    on("GET", /\/exit-preview/, () => json({ sharesAtoms: "50000000", claim: { usdcAtoms: "50000000", xlmAtoms: "200000000" } }));
    on("GET", /\/balances$/, () => json(short()));
    page("money");
    await click("Take out");
    await open();
    expect(boxes().length).toBeGreaterThan(0);
    expect(boxes().filter((b) => b.checked)).toEqual([]);
    await screen.findByText("You get about");
    await click("Review");
    await waitFor(() => expect(posted(/exits$/)).toHaveLength(1));
    expect(posted(/exits$/)[0]!.body).toMatchObject({ forfeit: [] });
    cleanup();
  });

  it("says a pool it could not read is not known, and offers it", async () => {
    sheet(() => "unknown");
    await open();
    const line = within(screen.getByRole("list", { name: "Lending pools" }));
    expect(line.getByText("Not known whether it can pay")).toBeTruthy();
    expect(line.getByText("Your part now: about 4 USDC")).toBeTruthy();
  });

  it.each<[PoolState, string, boolean]>([["can", "Can pay", false], ["cannot", "Can't pay all of it now", true], ["unknown", "Not known whether it can pay", true]])(
    "a pool that reads %s", (state, words, offered) => {
      render(<StuckPools balances={dto()} mine={100_000_000n} pools={[{ leg: pool, state }]} given={[]} onGive={() => {}} onAnyway={() => {}} />);
      expect(screen.getByText(words)).toBeTruthy();
      expect(!!poolBox()).toBe(offered);
      expect(!!screen.queryByText("No lending pool is stuck, so there is nothing to give up.")).toBe(!offered);
      expect(!!screen.queryByRole("button", { name: ANYWAY })).toBe(!offered);
    });

  it("shows the normal way only, with what truly happens, and no choice beside it", async () => {
    sheet();
    await click("More options");
    expect(screen.queryByRole("radio", { name: "Nothing moves" })).toBeNull();
    expect(screen.queryByRole("list", { name: "Lending pools" })).toBeNull();
    expect(document.body.textContent).toContain("paid from the group's cash when there is enough. Otherwise this attempt fails and nothing is lost. Try it the normal way first.");
  });

  it("says giving up is not needed where the cash covers the member's part, and offers none", async () => {
    sheet(() => "cannot", true);
    await screen.findByText("You get about");
    await open();
    expect(await screen.findByText("The group's cash covers your part, so there is nothing to give up.")).toBeTruthy();
    expect(screen.getByText("The group's cash covers your part of this coin.")).toBeTruthy();
    expect(poolBox()).toBeNull();
  });

  it("cannot name an amount where a coin is in two pools", () => {
    const two = { ...dto()!, positions: [{ pool: POOL, asset: "USDC" as const }, { pool: OTHER_CONTRACT, asset: "USDC" as const }] };
    expect(partAtoms(two, pool, 100_000_000n)).toBeNull();
    expect(partAtoms(null, pool, 100_000_000n)).toBeNull();
    expect(partAtoms(dto(), pool, 100_000_000n)).toBe(40_000_000n);
  });

  it("makes the review anew when the pool changes before the passkey, with its tick off for good", async () => {
    const view = sheet(() => "cannot");
    await open();
    await user().click(poolBox()!);
    await screen.findByText("You get about");
    await click("Review");
    expect(await screen.findByText("Take out?")).toBeTruthy();
    view.rerender(() => "can");
    expect(await screen.findByText(/A lending pool changed while you were checking/)).toBeTruthy();
    expect(screen.queryByText("Take out?")).toBeNull();
    view.rerender(() => "cannot");
    expect(poolBox()!.checked).toBe(false);
  });
});

const fact = (state: "CAN" | "CANNOT" | "NOT_KNOWN", over: Record<string, unknown> = {}) => ({
  pool: POOL, asset: "USDC", state, positionAtoms: "400000000", freeAtoms: "900000000", partAtoms: "20000000", ...over,
});
const facts = (pools: ReturnType<typeof fact>[], cash = "600000000", reserved = "590000000") => ({
  groupId: group().groupId, ledger: 1234, time: new Date().toISOString(), totalShares: "1000000000",
  me: { sharesAtoms: "100000000", lockedSharesAtoms: "0" },
  coins: [{ asset: "USDC", cashAtoms: cash, reservedExitAtoms: reserved }, { asset: "XLM", cashAtoms: "4000000000", reservedExitAtoms: "0" }],
  pools,
});
const whole = () => <Leave where={{ groupId: group().groupId, group: group(), member: MEMBER }} balances={null} holders={null} onClose={() => {}} />;
const forfeited = () => (posted(/exits$/)[0]!.body as { forfeit: unknown[] }).forfeit;
const gone = { leg: "POOL", pool: POOL, asset: "USDC" };

describe("a pool that has stopped answering", () => {
  it("can still be given up when the balances and the preview fail with it, and the exit is prepared without it", async () => {
    on("GET", /\/balances$/, () => refusal("READ_UNAVAILABLE", 503));
    on("GET", /\/exit-preview/, () => refusal("READ_UNAVAILABLE", 503));
    on("GET", /\/pool-facts/, () => json(facts([fact("NOT_KNOWN", { positionAtoms: null, freeAtoms: null, partAtoms: null })])));
    render(whole());
    // Half of the member's free shares, from the vault's own books.
    await screen.findByText("of your share");
    await open();
    await user().click(await screen.findByRole("checkbox", { name: /in lending pool/ }));
    // Without the pool, what is left is the cash that is not set aside, sliced as the contract slices it.
    await screen.findByText("You get about");
    await click("Review");
    await waitFor(() => expect(posted(/exits$/)).toHaveLength(1));
    expect(forfeited()).toEqual([gone]);
  });

  it("says that any amount is accepted where an amount cannot be known", async () => {
    on("GET", /\/balances$/, () => refusal("READ_UNAVAILABLE", 503));
    on("GET", /\/exit-preview/, () => refusal("READ_UNAVAILABLE", 503));
    on("GET", /\/pool-facts/, () => json(facts([fact("NOT_KNOWN", { positionAtoms: null, freeAtoms: null, partAtoms: null })])));
    render(whole());
    await screen.findByText("of your share");
    await click("More options");
    expect(await screen.findByText(/any amount is accepted/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Review" }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("a pool that says it can pay", () => {
  const can = () => {
    on("GET", /\/exit-preview/, () => json({ sharesAtoms: "50000000", claim: { usdcAtoms: "50000000", xlmAtoms: "200000000" } }));
    on("GET", /\/pool-facts/, () => json(facts([fact("CAN")])));
    render(whole());
  };

  it("can be given up all the same, one quiet step further away", async () => {
    can();
    await screen.findByText("You get about");
    await open();
    expect(await screen.findByText("Can pay")).toBeTruthy();
    expect(poolBox()).toBeNull();
    await click(ANYWAY);
    await user().click(poolBox()!);
    await click("Review");
    await waitFor(() => expect(posted(/exits$/)).toHaveLength(1));
    expect(forfeited()).toEqual([gone]);
  });

  it("is offered at once after an attempt in this group has failed", async () => {
    can();
    on("POST", /\/exits$/, () => refusal("REQUEST_INVALID", 400, "InsufficientLiquidity"));
    await screen.findByText("You get about");
    await click("Review");
    await waitFor(() => expect(posted(/exits$/)).toHaveLength(1));
    cleanup();
    render(whole());
    expect(await screen.findByRole("checkbox", { name: /in lending pool/ })).toBeTruthy();
  });

  it("is not called covered when the cash is one atom short of the sum the contract rounds once", async () => {
    // Half the shares, cash 11 atoms and a position of 13: the two halves rounded apart are 11, which the cash covers;
    // the contract rounds the half of their sum once, 12, which it does not.
    on("GET", /\/exit-preview/, () => json({ sharesAtoms: "50000000", claim: { usdcAtoms: "11", xlmAtoms: "0" } }));
    on("GET", /\/pool-facts/, () => json({ ...facts([fact("CANNOT", { positionAtoms: "13", partAtoms: "6" })], "11", "0"), totalShares: "100000000" }));
    render(whole());
    await screen.findByText("You get about");
    await open();
    expect(await screen.findByText("Can't pay all of it now")).toBeTruthy();
    expect(poolBox()).toBeTruthy();
  });

  it("turns cash coverage off when Free cash is given up, matching plan_exit", async () => {
    on("GET", /\/exit-preview/, () => json({ sharesAtoms: "50000000", claim: { usdcAtoms: "50000000", xlmAtoms: "200000000" } }));
    on("GET", /\/pool-facts/, () => json(facts([fact("CANNOT")], "600000000", "0")));
    render(whole());
    await screen.findByText("You get about");
    await open();
    expect(await screen.findByText("The group's cash covers your part of this coin.")).toBeTruthy();
    await user().click(screen.getByRole("checkbox", { name: /all the USDC cash/ }));
    expect(screen.queryByText("The group's cash covers your part of this coin.")).toBeNull();
    expect(screen.getByText("Can't pay all of it now")).toBeTruthy();
    expect(poolBox()).toBeTruthy();
  });

  it("keeps cash coverage when only Reserved cash is given up and cash still covers the whole claim", async () => {
    on("GET", /\/exit-preview/, () => json({ sharesAtoms: "50000000", claim: { usdcAtoms: "50000000", xlmAtoms: "200000000" } }));
    on("GET", /\/pool-facts/, () => json(facts([fact("CANNOT")], "600000000", "0")));
    render(whole());
    await screen.findByText("You get about");
    await open();
    expect(await screen.findByText("The group's cash covers your part of this coin.")).toBeTruthy();
    await user().click(screen.getByRole("checkbox", { name: /USDC set aside for queued withdrawals/ }));
    expect(screen.getByText("The group's cash covers your part of this coin.")).toBeTruthy();
    expect(poolBox()).toBeNull();
  });

  it("does not call a coin covered when reserved cash exceeds cash", async () => {
    on("GET", /\/exit-preview/, () => json({ sharesAtoms: "50000000", claim: { usdcAtoms: "0", xlmAtoms: "0" } }));
    on("GET", /\/pool-facts/, () => json(facts([fact("CANNOT", { positionAtoms: "100" })], "100", "200")));
    render(whole());
    await screen.findByText("You get about");
    await open();
    expect(screen.getByText("Can't pay all of it now")).toBeTruthy();
    expect(poolBox()).toBeTruthy();
  });
});

describe("before the passkey", () => {
  it("reads the pools again, and signs nothing if a pool given up can pay by now", async () => {
    let state: "CAN" | "CANNOT" = "CANNOT";
    on("GET", /\/exit-preview/, () => json({ sharesAtoms: "50000000", claim: { usdcAtoms: "50000000", xlmAtoms: "200000000" } }));
    on("GET", /\/pool-facts/, () => json(facts([fact(state)])));
    // The request as it would be prepared: half the cash of the coin without the pool, and 99 of 100 of that at least.
    const { xdr } = await import("../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js");
    const leg = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Pool"), address(POOL), xdr.ScVal.scvU32(0)]);
    const tree = exitTree(29_700_000n, 198_000_000n, 50_000_000n);
    on("POST", /\/exits$/, () => json(operation("REDEEM_IN_KIND", { ...tree, args: tree.args.map((a, i) => (i === 4 ? xdr.ScVal.scvVec([leg]) : a)) },
      { operationId: OP, sharesAtoms: "50000000", minAmounts: { usdcAtoms: "29700000", xlmAtoms: "198000000" } })));
    render(whole());
    await screen.findByText("You get about");
    await open();
    await user().click(await screen.findByRole("checkbox", { name: /in lending pool/ }));
    await click("Review");
    const approve = await screen.findByRole("button", { name: "Approve with passkey" });
    await waitFor(() => expect((approve as HTMLButtonElement).disabled).toBe(false));
    state = "CAN";
    await user().click(approve);
    expect(await screen.findByText(/can pay now, so nothing was signed/)).toBeTruthy();
    expect(posted(/signature$/)).toHaveLength(0);
  });

  it("stops before the passkey when the vault's cash has come to cover the claim even if the pool still says CANNOT", async () => {
    let cashNowCovers = false;
    const { xdr } = await import("../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js");
    const leg = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Pool"), address(POOL), xdr.ScVal.scvU32(0)]);
    const tree = exitTree(29_700_000n, 198_000_000n, 50_000_000n);
    on("GET", /\/exit-preview/, () => json({ sharesAtoms: "50000000", claim: { usdcAtoms: "50000000", xlmAtoms: "200000000" } }));
    on("GET", /\/pool-facts/, () => json(facts([fact("CANNOT")], "600000000", cashNowCovers ? "0" : "590000000")));
    on("POST", /\/exits$/, () => json(operation("REDEEM_IN_KIND", { ...tree, args: tree.args.map((a, i) => (i === 4 ? xdr.ScVal.scvVec([leg]) : a)) },
      { operationId: OP, sharesAtoms: "50000000", minAmounts: { usdcAtoms: "29700000", xlmAtoms: "198000000" } })));
    render(whole());
    await screen.findByText("You get about");
    await open();
    await user().click(await screen.findByRole("checkbox", { name: /in lending pool/ }));
    await click("Review");
    const approve = await screen.findByRole("button", { name: "Approve with passkey" });
    await waitFor(() => expect((approve as HTMLButtonElement).disabled).toBe(false));
    cashNowCovers = true;
    await user().click(approve);
    expect(await screen.findByText(/can pay .* now.*nothing was signed/i)).toBeTruthy();
    expect(posted(/signature$/)).toHaveLength(0);
  });

  it("still stops for a pool that could not pay before and can now, after an earlier attempt failed", async () => {
    let cashNowCovers = false;
    sessionStorage.setItem(`take-out-failed:${group().groupId}`, "1");
    const { xdr } = await import("../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js");
    const leg = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Pool"), address(POOL), xdr.ScVal.scvU32(0)]);
    const tree = exitTree(29_700_000n, 198_000_000n, 50_000_000n);
    on("GET", /\/exit-preview/, () => json({ sharesAtoms: "50000000", claim: { usdcAtoms: "50000000", xlmAtoms: "200000000" } }));
    on("GET", /\/pool-facts/, () => json(facts([fact("CANNOT")], "600000000", cashNowCovers ? "0" : "590000000")));
    on("POST", /\/exits$/, () => json(operation("REDEEM_IN_KIND", { ...tree, args: tree.args.map((a, i) => (i === 4 ? xdr.ScVal.scvVec([leg]) : a)) },
      { operationId: OP, sharesAtoms: "50000000", minAmounts: { usdcAtoms: "29700000", xlmAtoms: "198000000" } })));
    render(whole());
    await screen.findByText("You get about");
    await user().click(await screen.findByRole("checkbox", { name: /in lending pool/ }));
    await click("Review");
    const approve = await screen.findByRole("button", { name: "Approve with passkey" });
    await waitFor(() => expect((approve as HTMLButtonElement).disabled).toBe(false));
    cashNowCovers = true;
    await user().click(approve);
    expect(await screen.findByText(/can pay .* now.*nothing was signed/i)).toBeTruthy();
    expect(posted(/signature$/)).toHaveLength(0);
    sessionStorage.clear();
  });

  it("does not hold up somebody who chose to give up anyway when cash now covers the claim", async () => {
    const { xdr } = await import("../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js");
    const leg = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Pool"), address(POOL), xdr.ScVal.scvU32(0)]);
    const tree = exitTree(29_700_000n, 198_000_000n, 50_000_000n);
    on("GET", /\/exit-preview/, () => json({ sharesAtoms: "50000000", claim: { usdcAtoms: "50000000", xlmAtoms: "200000000" } }));
    on("GET", /\/pool-facts/, () => json(facts([fact("CANNOT")], "600000000", "0")));
    on("POST", /\/exits$/, () => json(operation("REDEEM_IN_KIND", { ...tree, args: tree.args.map((a, i) => (i === 4 ? xdr.ScVal.scvVec([leg]) : a)) },
      { operationId: OP, sharesAtoms: "50000000", minAmounts: { usdcAtoms: "29700000", xlmAtoms: "198000000" } })));
    render(whole());
    await screen.findByText("You get about");
    await open();
    await click(ANYWAY);
    await user().click(await screen.findByRole("checkbox", { name: /in lending pool/ }));
    await click("Review");
    const approve = await screen.findByRole("button", { name: "Approve with passkey" });
    await waitFor(() => expect((approve as HTMLButtonElement).disabled).toBe(false));
    await user().click(approve);
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(1));
  });

  it("does not hold up somebody when the second pool-facts read fails", async () => {
    let failRead = false;
    const { xdr } = await import("../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js");
    const leg = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Pool"), address(POOL), xdr.ScVal.scvU32(0)]);
    const tree = exitTree(29_700_000n, 198_000_000n, 50_000_000n);
    on("GET", /\/exit-preview/, () => json({ sharesAtoms: "50000000", claim: { usdcAtoms: "50000000", xlmAtoms: "200000000" } }));
    on("GET", /\/pool-facts/, () => (failRead ? refusal("READ_UNAVAILABLE", 503) : json(facts([fact("CANNOT")]))));
    on("POST", /\/exits$/, () => json(operation("REDEEM_IN_KIND", { ...tree, args: tree.args.map((a, i) => (i === 4 ? xdr.ScVal.scvVec([leg]) : a)) },
      { operationId: OP, sharesAtoms: "50000000", minAmounts: { usdcAtoms: "29700000", xlmAtoms: "198000000" } })));
    render(whole());
    await screen.findByText("You get about");
    await open();
    await user().click(await screen.findByRole("checkbox", { name: /in lending pool/ }));
    await click("Review");
    const approve = await screen.findByRole("button", { name: "Approve with passkey" });
    await waitFor(() => expect((approve as HTMLButtonElement).disabled).toBe(false));
    failRead = true;
    await user().click(approve);
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(1));
  });
});
