// @vitest-environment jsdom
/** LOCAL_UNIT. One coin alone in a group of both: without a price only while the group holds none of the other. */
import { createHash } from "node:crypto";
import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ApiFailure } from "../src/lib/api.ts";
import { assetRefusal } from "../src/lib/asset-groups-words.ts";
import { atLeast } from "../src/lib/asset-groups.ts";
import { bytes, treeOf } from "./asset-groups-fixtures.ts";
import { firstParams } from "./asset-groups-terms-fixtures.ts";
import { active, at, balances, click, enabled, on, OP, operation, page, passkey, posted, SOURCES, useScreens, user } from "./asset-groups-screens-kit.tsx";
import { json } from "./helpers.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

useScreens();

/** What the ledger holds of XLM, as the server reads it each time it is asked. */
function holding(xlm: () => string) {
  on("GET", /\/balances$/, () => {
    const b = balances();
    return json({ ...b, assets: b.assets.map((a) => (a.asset === "XLM" ? { ...a, heldAtoms: xlm(), cashAtoms: xlm(), inPoolsAtoms: "0" } : a)) });
  });
}

describe("one coin alone without a price", () => {
  it("is offered for the coin the group can take that way, and no other", async () => {
    holding(() => "0");
    page("add");
    expect(await screen.findByRole("radio", { name: "USDC only" })).toBeTruthy();
    expect(screen.queryByRole("radio", { name: "XLM only" })).toBeNull();
  });

  it("is not offered while the group holds both and takes no price", async () => {
    page("add");
    await screen.findByLabelText("XLM, at most");
    expect(screen.queryByRole("radio", { name: "USDC only" })).toBeNull();
  });

  it("is taken back in plain words when the group gets the other coin", async () => {
    let xlm = "0";
    holding(() => xlm);
    page("add");
    await user().click(await screen.findByRole("radio", { name: "USDC only" }));
    xlm = "50000000";
    expect(await screen.findByText("The group holds XLM now, so USDC cannot be added on its own.", {}, { timeout: 20_000 })).toBeTruthy();
    expect(screen.queryByRole("radio", { name: "USDC only" })).toBeNull();
    expect(posted(/deposits$/)).toEqual([]);
    expect(passkey).not.toHaveBeenCalled();
  }, 30_000);

  /** 50 USDC alone, up to the approval, while the group holds no XLM. */
  async function review(xlm: () => string) {
    holding(xlm);
    const rules = Buffer.from(firstParams().toXdr());
    const hash = createHash("sha256").update(rules).digest("hex");
    const shares = 492_462_312n;
    const tree = treeOf("deposit");
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: { ...active, hash, paramsXdr: rules.toString("hex") }, proposal: null }));
    on("GET", /\/deposit-preview/, () => json({ sharesAtoms: String(shares), takes: { usdcAtoms: "500000000", xlmAtoms: "0" }, priced: false, band: null, valueAtoms: null, heldAtoms: null }));
    on("POST", /\/deposits$/, () => json(operation("DEPOSIT", { ...tree, args: tree.args.map((a, i) => (i === 5 ? bytes(hash) : a)) }, {
      operationId: OP, deadline: at(600), amounts: { usdcAtoms: "500000000", xlmAtoms: "0" }, minSharesAtoms: String(atLeast(shares)), rulesHash: hash, allowPriced: false,
    })));
    page("add");
    await user().click(await screen.findByRole("radio", { name: "USDC only" }));
    await user().type(screen.getByLabelText("Amount in USDC"), "50");
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(false));
    await click("Continue");
    await user().click(await screen.findByRole("checkbox", { name: /I own a share/ }));
    await click("Review");
    await enabled();
    expect(posted(/deposits$/)[0]!.body).toMatchObject({ kind: "ONE", asset: "USDC", allowPriced: false });
  }

  it("asks the passkey when the ledger still holds none of the other coin", async () => {
    await review(() => "0");
    await click("Approve with passkey");
    await waitFor(() => expect(passkey).toHaveBeenCalledTimes(1));
  });

  it("asks again before the passkey, and signs nothing if the other coin has arrived", async () => {
    let xlm = "0";
    await review(() => xlm);
    xlm = "50000000";
    await click("Approve with passkey");
    expect(await screen.findByText(/The group holds XLM now, so USDC cannot be added on its own\./)).toBeTruthy();
    expect(passkey).not.toHaveBeenCalled();
  });
});

describe("both coins while the group's money is lent out", () => {
  it("is said before anything can be approved", async () => {
    holding(() => "50000000");
    on("GET", /\/deposit-preview/, () => json({ error: { code: "REQUEST_INVALID", field: "BOTH_WHILE_LENT", requestId: "r1" } }, 400));
    page("add");
    await user().type(await screen.findByLabelText("USDC, at most"), "5");
    expect(await screen.findByText("Some of this group's money is lent out, so both coins can't be added together just now. Nothing was sent.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(true);
    expect(posted(/deposits$/)).toEqual([]);
  });

  it("never shows a member the network's own name for a refusal", () => {
    expect(assetRefusal(new ApiFailure("REQUEST_INVALID", 400, "r1", "SIMULATION_FAILED"))).toBe("The network would not take this request, so nothing was sent. Go back and try again.");
  });
});

describe("an amount typed before the group's figures are read", () => {
  it("fills in the other coin once they are there", async () => {
    let answer: () => void = () => {};
    const read = new Promise<void>((resolve) => { answer = resolve; });
    on("GET", /\/balances$/, async () => { await read; return json(balances()); });
    page("add");
    await user().type(await screen.findByLabelText("USDC, at most"), "5");
    expect((screen.getByLabelText("XLM, at most") as HTMLInputElement).value).toBe("");
    answer();
    await waitFor(() => expect((screen.getByLabelText("XLM, at most") as HTMLInputElement).value).not.toBe(""));
  });
});
