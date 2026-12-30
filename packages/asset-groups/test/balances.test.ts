/** LOCAL_UNIT. The balance of a group: what is read side by side, and what a source that fails takes with it. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Refusal } from "@sync-stellar/domain";
import * as chain from "../src/chain.ts";
import { createAssetGroups, PINNED_ORACLE } from "../src/index.ts";
import { readSources } from "../src/pinned.ts";

vi.mock("../src/chain.ts", async (original) => ({
  ...(await original<typeof chain>()),
  verifyCode: vi.fn(), readBook: vi.fn(), readValuation: vi.fn(), readPools: vi.fn(), readShares: vi.fn(),
  previewRedeem: vi.fn(), readPriceFeeds: vi.fn(), readPrice: vi.fn(),
}));
vi.mock("../src/pinned.ts", async (original) => ({ ...(await original<object>()), readSources: vi.fn() }));

const on = vi.mocked(chain);
const sources = vi.mocked(readSources);
const FEED = [{ source: "REFLECTOR" }] as never;
const row = { group_id: "g", mode: "MIXED", priced_allowed: false, vault: "V", ready_at: new Date() };
const service = createAssetGroups({
  client: { network: { passphrase: "FIXTURE" } }, config: { oracle: PINNED_ORACLE },
  pool: { query: async (sql: string) => ({ rows: sql.includes("asset_groups a") ? [row] : [{ chain_group_id: "00", smart_account: "C" }] }) },
} as never);

beforeEach(() => {
  vi.resetAllMocks();
  row.mode = "MIXED";
  on.readBook.mockResolvedValue({ free: [30n, 50n], earmarked: [0n, 0n], totalShares: 10n, locked: 1n } as never);
  on.readValuation.mockResolvedValue({ held: [40n, 50n], ledger: 7 });
  on.readPools.mockResolvedValue([]);
  on.readShares.mockImplementation(async (_client, _vault, _member, fn) => (fn === "locked" ? 1n : 4n));
  on.previewRedeem.mockResolvedValue([16n, 20n] as never);
  on.readPriceFeeds.mockResolvedValue(FEED);
  on.readPrice.mockResolvedValue({ lo_num: 1n, lo_den: 10n, hi_num: 1n, hi_den: 7n } as never);
  sources.mockResolvedValue({ pricedDeposit: false, oracles: [PINNED_ORACLE] });
});

describe("the balance of a group", () => {
  it("is put together from every read, with the high end of its worth rounded up", async () => {
    expect(await service.balances("u", "g")).toMatchObject({
      ledger: 7, totalShares: "10", lockedShares: "1", me: { sharesAtoms: "4", lockedSharesAtoms: "1", claim: { usdcAtoms: "16", xlmAtoms: "20" } },
      assets: [{ asset: "USDC", cashAtoms: "30", inPoolsAtoms: "10" }, { asset: "XLM", cashAtoms: "50", inPoolsAtoms: "0" }],
      value: { status: "OK", lowAtoms: "45", highAtoms: "48", prices: FEED },
    });
  });

  it("says the oldest ledger of any read, so that one figure from before a payment is not taken for a later one", async () => {
    on.readValuation.mockResolvedValue({ held: [40n, 50n], ledger: 9 });
    on.readShares.mockImplementation(async (_client, _vault, _member, fn, seen) => { seen?.(fn === "locked" ? 8 : 6); return fn === "locked" ? 1n : 4n; });
    expect((await service.balances("u", "g")).ledger).toBe(6);
  });

  it("asks what does not depend on another answer at once, and only after the code was checked", async () => {
    let open = () => {};
    on.verifyCode.mockReturnValue(new Promise<void>((resolve) => { open = resolve; }));
    on.readBook.mockReturnValue(new Promise(() => {}));
    void service.balances("u", "g");
    await vi.waitFor(() => expect(on.verifyCode).toHaveBeenCalled());
    for (const read of [on.readBook, on.readValuation, on.readPools, on.readShares, sources]) expect(read).not.toHaveBeenCalled();
    open();
    await vi.waitFor(() => expect(on.readShares).toHaveBeenCalledTimes(2));
    for (const read of [on.readBook, on.readValuation, on.readPools, sources]) expect(read).toHaveBeenCalledTimes(1);
  });

  it("reads nothing more of a vault whose code is not the recorded one", async () => {
    on.verifyCode.mockRejectedValue(new Refusal("CAPABILITY_UNAVAILABLE", { field: "code" }));
    await expect(service.balances("u", "g")).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    expect(on.readBook).not.toHaveBeenCalled();
  });

  it("does not lose the balance to unreadable price sources while there is no XLM to price", async () => {
    sources.mockRejectedValue(new Refusal("READ_FAILED", { fn: "config" }));
    on.readValuation.mockResolvedValue({ held: [40n, 0n], ledger: 7 });
    expect((await service.balances("u", "g")).value).toEqual({ status: "OK", asset: "USDC", lowAtoms: "40", highAtoms: "40", prices: [] });
    on.readValuation.mockResolvedValue({ held: [40n, 50n], ledger: 7 });
    await expect(service.balances("u", "g")).rejects.toMatchObject({ code: "READ_FAILED" });
  });

  it("asks no price of sources that are not the pinned ones", async () => {
    sources.mockResolvedValue({ pricedDeposit: false, oracles: [] });
    expect((await service.balances("u", "g")).value).toEqual({ status: "UNAVAILABLE", reason: "price_sources", prices: [] });
    expect(on.readPrice).not.toHaveBeenCalled();
    expect(on.readPriceFeeds).not.toHaveBeenCalled();
  });

  it("says that the worth is not known when the vault refuses a price, and keeps the rest", async () => {
    on.readPrice.mockRejectedValue(new Refusal("READ_UNAVAILABLE", { field: "price", reason: "StalePrice" }));
    expect(await service.balances("u", "g")).toMatchObject({ value: { status: "UNAVAILABLE", reason: "StalePrice", prices: FEED }, assets: [{ heldAtoms: "40" }, { heldAtoms: "50" }] });
  });

  it("fails as a whole when a price read breaks down, as before", async () => {
    on.readPrice.mockRejectedValue(new Error("FIXTURE network"));
    await expect(service.balances("u", "g")).rejects.toThrow("FIXTURE network");
  });

  it("asks no price source for a group of one coin", async () => {
    row.mode = "USDC_ONLY";
    expect((await service.balances("u", "g")).value).toMatchObject({ status: "OK", highAtoms: "40" });
    expect(sources).not.toHaveBeenCalled();
  });
});
