// @vitest-environment jsdom
/** LOCAL_UNIT. The Money tab of a group that holds coins: its page, adding, taking out and withdrawals, up to the passkey. */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { atLeast } from "../src/lib/asset-groups.ts";
import { setAssetPins } from "../src/lib/asset-groups-check.ts";
import { track } from "../src/lib/operations.ts";
import { followAtoms, partShares, payout } from "../src/views/group/money-tab/sums.ts";
import { TOKENS } from "../src/lib/pins.ts";
import { withdrawalState } from "../src/views/asset-groups/Withdrawals.tsx";
import {
  address, bytes, i128, MEMBER, NOW, OTHER_CONTRACT, POOL, SECONDS, transfer, treeOf, u32, u64, type Tree,
} from "./asset-groups-fixtures.ts";
import { createHash } from "node:crypto";
import type { AssetOperation } from "@sync-stellar/schemas";
import { firstParams } from "./asset-groups-terms-fixtures.ts";
import { json, OTHER, refusal } from "./helpers.ts";
import {
  OP, RULES, HASH, at, balances, active, operation, SOURCES, asked, on, posted, passkey, ledger, transaction, sent, user, page, click, approveButton, enabled, exitTree, emptyVec, exitConsent, useScreens, type Consent,
} from "./asset-groups-screens-kit.tsx";

// The server's digest, which the fixtures use, opens the database migrations on import: a browser-like run cannot.
vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
// In a browser-like run bytes come from two realms, and the Stellar SDK accepts only one: use Node's for both.
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

useScreens();

const sheet = () => screen.getByRole("dialog");
const exact = () => sheet().querySelector("details.exact")!;
const takeOut = () => click("Take out");
const all = async () => user().click(await screen.findByRole("radio", { name: "All" }));
/** Takes out all the free shares, up to the approval. */
async function exit(change: (t: Tree) => Tree = (t) => t, consent: Partial<Consent> = {}, over: Partial<AssetOperation> = {}) {
  const none = await emptyVec();
  const tree = exitTree();
  tree.args[4] = none;
  on("POST", /\/exits$/, () => json(operation("REDEEM_IN_KIND", change(tree), { ...exitConsent, ...consent }, over)));
  page("money");
  await takeOut();
  await all();
  await screen.findByText("You get about");
  await click("Review");
}

describe("the money page", () => {
  it("shows each coin, the pools, an estimate marked as one, and the member's share", async () => {
    page("money");
    await screen.findByText(/Estimated value of everything/);
    await click(/USDC cash/);
    const text = document.body.textContent!;
    expect(text).toContain("about 200 USDC to 210 USDC. An estimate, not a payment.");
    expect(text).toContain("ledger 1234");
    expect(text).toContain("Prices from one source, the oldest less than a minute ago.");
    expect(text).toContain("Reflector, XLM/USD");
    expect(text).toContain("10%");
    expect(text).toContain("10 USDC and 40 XLM");
    expect(text).toContain(POOL);
  });

  it("keeps the way out when nothing can be read, deposits are off and no price exists", async () => {
    for (const path of [/\/balances$/, /\/holders$/, /\/terms$/, /\/withdrawals$/, /\/exit-preview/]) on("GET", path, () => refusal("READ_UNAVAILABLE", 503));
    page("money", { newDepositsEnabled: false, status: "PENDING" });
    await takeOut();
    await user().type(screen.getByLabelText("Shares to give back"), "10");
    expect(await screen.findByText(/You can still take it out/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Review" }).hasAttribute("disabled")).toBe(false);
    expect(document.body.textContent).toContain("you need no money in your account");
  });

  it("shows names and server words as text, never as markup", async () => {
    const bad = "<img src=x onerror=alert(1)>";
    on("GET", /\/balances$/, () => json({ ...balances(), value: { status: "UNAVAILABLE", reason: bad, prices: [] } }));
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: { ...active, summary: bad }, proposal: null }));
    page("money", {}, bad);
    await screen.findByText(/No estimate of the whole value/);
    expect(document.querySelector(".asset-value bdi")!.textContent).toBe(bad);
    expect(document.querySelector("img")).toBeNull();
    cleanup();
    page("rules", {}, bad);
    await screen.findByText(/Rules in force/);
    expect(document.querySelector("img")).toBeNull();
    expect(document.body.textContent).toContain(bad);
  });
});

describe("the estimate and the age of its prices", () => {
  const priced = (prices: unknown[]) => on("GET", /\/balances$/, () => json({ ...balances(), value: { ...balances().value, prices } }));
  const price = (source: string, pair: string, time: string | null) => ({ source, pair, contract: OTHER_CONTRACT, time });

  it("says how old the oldest price is, in one line, with the times folded away", async () => {
    priced([price("REFLECTOR", "XLM/USD", at(-540)), price("CHAINLINK", "XLM/USD", at(-60))]);
    page("money");
    expect(await screen.findByText("Prices from two sources, the oldest 9 minutes ago.")).toBeTruthy();
    expect(screen.getByText("Price details").closest("details")!.hasAttribute("open")).toBe(false);
    expect(document.body.textContent).toContain("Estimated value of everything");
  });

  it.each([
    ["a price is older than the group allows", at(-601), /older than this group allows/],
    ["a price has no time", null, /a price cannot be read/],
  ])("gives no estimate when %s", async (_name, time, words) => {
    priced([price("REFLECTOR", "XLM/USD", time), price("CHAINLINK", "XLM/USD", at(-60))]);
    page("money");
    expect(await screen.findByText(words)).toBeTruthy();
    expect(document.body.textContent).not.toContain("Estimated value of everything");
  });
});

describe("leaving", () => {
  it("says a part is of what is free, and how much of the whole share that is, when some is waiting", async () => {
    const b = balances();
    on("GET", /\/balances$/, () => json({ ...b, me: { ...b.me, sharesAtoms: "100000000", lockedSharesAtoms: "40000000" } }));
    page("money");
    await takeOut();
    await all();
    expect(sheet().querySelector(".money-big")!.textContent).toBe("100%of what is free (60% of your share)");
    fireEvent.change(screen.getByRole("slider"), { target: { value: "100" } });
    expect(sheet().querySelector(".money-big")!.textContent).toBe("100%of what is free (60% of your share)");
  });

  it("says about beside the large figures on the question, with the least right under them", async () => {
    await exit();
    await enabled();
    const chips = sheet().querySelector(".money-chips")!;
    expect(chips.previousElementSibling!.textContent).toBe("About");
    expect(chips.nextElementSibling!.textContent).toMatch(/^Never less than .+ USDC and .+ XLM$/);
  });

  it("offers all free shares, signs what was checked, and says done only when the server reads it from the ledger", async () => {
    await exit();
    await enabled();
    expect(exact().hasAttribute("open")).toBe(false);
    expect(exact().textContent).toContain("cannot be had back. Use Add money.");
    expect(posted(/exits$/)[0]!.body).toEqual({ sharesAtoms: "100000000", minUsdcAtoms: "1", minXlmAtoms: "2", forfeit: [] });
    await click("Approve with passkey");
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(1));
    expect(passkey).toHaveBeenCalledTimes(1);
    expect(await screen.findAllByText("Submitted")).not.toHaveLength(0);
    expect(screen.queryByText("Confirmed")).toBeNull();
    ledger.finality = "CONFIRMED";
    expect(await screen.findAllByText("Confirmed", {}, { timeout: 8000 })).not.toHaveLength(0);
  }, 20_000);

  it("reopened mid-way, reads the result again and neither signs nor sends", async () => {
    await exit();
    await enabled();
    await click("Approve with passkey");
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(1));
    cleanup();
    passkey.mockClear();
    asked.length = 0;
    ledger.finality = "CONFIRMED";
    page("money");
    expect(await screen.findByText("Confirmed", {}, { timeout: 8000 })).toBeTruthy();
    expect(passkey).not.toHaveBeenCalled();
    expect(asked.filter((a) => a.method === "POST")).toEqual([]);
  }, 20_000);

  it("reopened while the signature is still on its way, says it is unknown and warns before another", async () => {
    await exit();
    await enabled();
    on("POST", /\/signature$/, () => new Promise<Response>(() => {}));
    await click("Approve with passkey");
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(1));
    cleanup();
    passkey.mockClear();
    const none = await emptyVec();
    const tree = exitTree();
    tree.args[4] = none;
    on("POST", /\/exits$/, () => json(operation("REDEEM_IN_KIND", tree, exitConsent, { operationId: "88888888-8888-4888-8888-888888888888" })));
    page("money");
    expect(await screen.findByText(/No answer yet about whether it was sent/)).toBeTruthy();
    // The address is still the one for taking out, so the sheet is there again.
    await all();
    await screen.findByText("You get about");
    await click("Review");
    expect(await screen.findByText(/could do it twice/)).toBeTruthy();
    expect((await approveButton()).hasAttribute("disabled")).toBe(true);
    expect(passkey).not.toHaveBeenCalled();
  });

  it("forgets a signature the server refused", async () => {
    await exit();
    await enabled();
    on("POST", /\/signature$/, () => refusal("REQUEST_INVALID", 400));
    await click("Approve with passkey");
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(1));
    await enabled();
    expect(screen.queryByText(/No answer yet/)).toBeNull();
  });

  it("a lost answer reads as unknown, never as done, and is only asked again with the same signature", async () => {
    await exit();
    await enabled();
    on("POST", /\/signature$/, () => Promise.reject(new TypeError("offline")));
    await click("Approve with passkey");
    expect(await screen.findByText(/did not say whether this was sent/)).toBeTruthy();
    expect(screen.queryByText("Confirmed")).toBeNull();
    on("POST", /\/signature$/, () => json({ ...sent, transaction: transaction() }));
    await user().click(within(sheet()).getByRole("button", { name: "Ask for the result of this same request" }));
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(2));
    expect(posted(/signature$/)[1]!.body).toEqual(posted(/signature$/)[0]!.body);
    expect(passkey).toHaveBeenCalledTimes(1);
  });
});

describe("the screen refuses before the passkey prompt", () => {
  const refused = async (words: RegExp) => {
    expect(await screen.findByText("Signing is blocked.")).toBeTruthy();
    expect(document.querySelector(".notice-error")!.textContent).toMatch(words);
    expect((await approveButton()).hasAttribute("disabled")).toBe(true);
    expect(exact().hasAttribute("open")).toBe(true);
    await user().click(await approveButton());
    expect(passkey).not.toHaveBeenCalled();
    expect(posted(/signature$/)).toEqual([]);
  };

  it("a changed amount", async () => { await exit((t) => ({ ...t, args: t.args.map((a, i) => (i === 1 ? i128(100_000_001n) : a)) })); await refused(/shares differs/); });
  it("a lowered minimum", async () => { await exit((t) => ({ ...t, args: t.args.map((a, i) => (i === 2 ? i128(0n) : a)) })); await refused(/lowest USDC/); });
  it("a swapped contract address", async () => { await exit((t) => ({ ...t, contract: OTHER_CONTRACT })); await refused(/not this group's/); });
  it("another group's request", async () => { await exit((t) => t, {}, { groupId: OTHER }); await refused(/another group/); });
  it("another kind of action", async () => { await exit((t) => t, {}, { kind: "PAUSE" }); await refused(/different kind/); });
  it("a server restatement that differs from the screen", async () => { await exit((t) => t, { sharesAtoms: "1" }); await refused(/differs from what you chose/); });
  it("a challenge for something else", async () => { await exit((t) => t, {}, { signingPayload: "AAAA" }); await refused(/challenge/); });
  it("an expired request, which offers only a new one", async () => {
    await exit((t) => t, {}, { expiresAt: at(-1) });
    expect(await screen.findByText("Signing is blocked.")).toBeTruthy();
    expect(document.querySelector(".notice-error")!.textContent).toMatch(/expired/);
    expect(screen.queryByRole("button", { name: "Approve with passkey" })).toBeNull();
    expect(screen.getByRole("button", { name: "Prepare a new request" })).toBeTruthy();
    expect(passkey).not.toHaveBeenCalled();
  });
  it("a wrong coin listing does not stand between a member and the way out", async () => {
    const none = await emptyVec();
    const tree = exitTree();
    tree.args[4] = none;
    on("POST", /\/exits$/, () => json(operation("REDEEM_IN_KIND", tree, exitConsent)));
    page("money", { assets: [] });
    await takeOut();
    await all();
    await screen.findByText("You get about");
    await click("Review");
    await enabled();
  });
  it("contracts this build has not reviewed", async () => {
    setAssetPins(null);
    await exit();
    expect(await screen.findByText(/These actions are not on yet/)).toBeTruthy();
    expect((await approveButton()).hasAttribute("disabled")).toBe(true);
    expect(passkey).not.toHaveBeenCalled();
  });
});

describe("adding money", () => {
  const ratioConsent = { operationId: OP, deadline: at(600), maxAmounts: { usdcAtoms: "500000000", xlmAtoms: "2000000000" }, amounts: { usdcAtoms: "500000000", xlmAtoms: "1900000000" }, minSharesAtoms: String(atLeast(492_462_312n)), rulesHash: RULES };
  /** Enough shares out for the made-up quote to be one its amounts can buy: 190 XLM for 49.2 shares. */
  const enoughShares = () => held("1000000000", "4000000000", { totalShares: "1100000000" });
  const fill = async (tree = treeOf("deposit_ratio"), consent: Partial<Consent> = {}) => {
    const activeBytes = Buffer.from(firstParams().toXdr());
    const activeHash = createHash("sha256").update(activeBytes).digest("hex");
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: { ...active, hash: activeHash, paramsXdr: activeBytes.toString("hex") }, proposal: null }));
    const rulesTree = consent.rulesHash ? tree : { ...tree, args: tree.args.map((a, i) => (i === 5 ? bytes(activeHash) : a)) };
    const rulesConsent = consent.rulesHash ? consent : { ...consent, rulesHash: activeHash };
    on("POST", /\/deposits$/, () => json(operation("DEPOSIT", rulesTree, { ...ratioConsent, ...rulesConsent })));
    page("add");
    await user().type(await screen.findByLabelText("USDC, at most"), "50");
    await waitFor(() => expect((screen.getByLabelText("XLM, at most") as HTMLInputElement).value).toBe("200"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(false));
    await click("Continue");
    await screen.findByTestId("worked-example");
  };

  it("shows the risk with the group's own figures and asks for agreement before anything is prepared", async () => {
    await fill();
    const words = screen.getByTestId("worked-example").textContent!;
    expect(words).toContain("Your coins go in50USDC190XLM");
    expect(words).toContain("You get 49.2462312 shares");
    expect(words).toMatch(/Leaving at once would pay about49\.\d+USDC19\d\.\d+XLM/);
    expect(document.body.textContent).toContain("Nothing is converted.");
    expect(screen.getByRole("button", { name: "Review" }).hasAttribute("disabled")).toBe(true);
    await user().click(screen.getByRole("checkbox", { name: /I own a share/ }));
    await click("Review");
    await enabled();
    expect(posted(/deposits$/)[0]!.body).toEqual({ kind: "BOTH", maxUsdcAtoms: "500000000", maxXlmAtoms: "2000000000", minSharesAtoms: "490000000" });
    await click("Approve with passkey");
    await waitFor(() => expect(passkey).toHaveBeenCalledTimes(1));
  });

  it("states the exact amounts the request takes, also when they moved since the preview", async () => {
    const tree = treeOf("deposit_ratio");
    tree.sub = [transfer(TOKENS.USDC, 500_000_000n), transfer(TOKENS.XLM, 1_800_000_000n)];
    await fill(tree, { amounts: { usdcAtoms: "500000000", xlmAtoms: "1800000000" } });
    await user().click(screen.getByRole("checkbox", { name: /I own a share/ }));
    await click("Review");
    await enabled();
    expect(screen.getByText("Taken from you, exactly").parentElement!.textContent).toContain("50 USDC and 180 XLM");
  });

  it("shows the figures that will be signed, and says a moved price before the passkey is offered", async () => {
    enoughShares();
    const tree = treeOf("deposit_ratio");
    tree.sub = [transfer(TOKENS.USDC, 500_000_000n), transfer(TOKENS.XLM, 1_950_000_000n)];
    await fill(tree, { amounts: { usdcAtoms: "500000000", xlmAtoms: "1950000000" }, sharesAtoms: "491000000" });
    await user().click(screen.getByRole("checkbox", { name: /I own a share/ }));
    await click("Review");
    expect(await screen.findByText("The price moved: 195 XLM, not 190 XLM.")).toBeTruthy();
    expect(screen.getByText("You would get fewer shares: 49.1, not 49.2462312.")).toBeTruthy();
    expect(sheet().querySelector(".money-chips")!.textContent).toBe("50USDC195XLM");
    expect(screen.getByText("Expected to be taken").parentElement!.textContent).toContain("195 XLM");
    expect(screen.getByText("Shares, about").parentElement!.textContent).toContain("49.1");
    // The figure the form showed stands only in the line that says it moved: nowhere else, chip or row.
    expect(sheet().textContent!.replace("The price moved: 195 XLM, not 190 XLM.", "")).not.toMatch(/190(\.\d+)?\s?XLM/);
    expect(screen.queryByRole("button", { name: "Approve with passkey" })).toBeNull();
    await click("Go on with these figures");
    await enabled();
    expect(passkey).not.toHaveBeenCalled();
  });

  it("offers no passkey when the shares named are fewer than the lowest number signed for", async () => {
    await fill(undefined, { sharesAtoms: "1000000" });
    await user().click(screen.getByRole("checkbox", { name: /I own a share/ }));
    await click("Review");
    expect(await screen.findByText(/fewer than the lowest number you sign for/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve with passkey" }).hasAttribute("disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "Go on with these figures" })).toBeNull();
    expect(screen.getByText("Shares, about").parentElement!.textContent).toContain("Not known");
    expect(screen.getByText("Your part of the group, about").parentElement!.textContent).toContain("Not known");
  });

  it("states no share figure or part that these amounts cannot buy", async () => {
    await fill(undefined, { sharesAtoms: "900000000000" });
    await user().click(screen.getByRole("checkbox", { name: /I own a share/ }));
    await click("Review");
    await enabled();
    expect(screen.getByText("Shares, about").parentElement!.textContent).toContain("Not known");
    expect(screen.getByText("Your part of the group, about").parentElement!.textContent).toContain("Not known");
  });

  it("never goes on to the passkey from a second Enter or a double click on going on with the new figures", async () => {
    enoughShares();
    const tree = treeOf("deposit_ratio");
    tree.sub = [transfer(TOKENS.USDC, 500_000_000n), transfer(TOKENS.XLM, 1_950_000_000n)];
    await fill(tree, { amounts: { usdcAtoms: "500000000", xlmAtoms: "1950000000" }, sharesAtoms: "491000000" });
    await user().click(screen.getByRole("checkbox", { name: /I own a share/ }));
    await click("Review");
    const go = await screen.findByRole("button", { name: "Go on with these figures" });
    go.focus();
    await user().keyboard("{Enter}");
    await enabled();
    const approve = screen.getByRole("button", { name: "Approve with passkey" });
    expect(approve).not.toBe(go);
    expect(document.activeElement?.textContent).toContain("The price moved");
    await user().keyboard("{Enter}");
    // The second click of a double click lands on whatever is under the pointer by then.
    fireEvent.click(approve, { detail: 2 });
    expect(passkey).not.toHaveBeenCalled();
    await user().click(approve);
    await waitFor(() => expect(passkey).toHaveBeenCalledTimes(1));
  });

  it("says nothing about a move when the request takes no more and gives no fewer shares", async () => {
    enoughShares();
    await fill(undefined, { sharesAtoms: "492462312" });
    await user().click(screen.getByRole("checkbox", { name: /I own a share/ }));
    await click("Review");
    await enabled();
    expect(sheet().textContent).not.toContain("moved");
  });

  it("lists both transfers of one approval, each with its amount, in the order signed, and keeps them so", async () => {
    const complaints = vi.spyOn(console, "error");
    await fill();
    await user().click(screen.getByRole("checkbox", { name: /I own a share/ }));
    await click("Review");
    await enabled();
    const rows = () => [...exact().querySelectorAll("dt")].filter((dt) => dt.textContent === "Transfer").map((dt) => dt.nextElementSibling!.textContent!.split(" atoms")[0]);
    expect(rows()).toEqual(["500000000", "1900000000"]);
    // Drawn again as the countdown runs: still two rows, not mixed up.
    await new Promise((r) => setTimeout(r, 1200));
    expect(rows()).toEqual(["500000000", "1900000000"]);
    expect(complaints.mock.calls.filter((c) => String(c[0]).includes("same key"))).toEqual([]);
    complaints.mockRestore();
  }, 20_000);

  const blocked = async (tree: Tree, words: RegExp, consent: Partial<Consent> = {}) => {
    await fill(tree, consent);
    await user().click(screen.getByRole("checkbox", { name: /I own a share/ }));
    await click("Review");
    expect(await screen.findByText("Signing is blocked.")).toBeTruthy();
    expect(document.querySelector(".notice-error")!.textContent).toMatch(words);
    expect(passkey).not.toHaveBeenCalled();
  };
  const honest = treeOf("deposit_ratio");
  it("refuses the wrong asset", () => blocked({ ...honest, sub: [transfer(TOKENS.XLM, 500_000_000n), honest.sub[1]!] }, /money that would move/));
  it("refuses a changed amount", () => blocked({ ...honest, args: honest.args.map((a, i) => (i === 2 ? i128(600_000_000n) : a)) }, /most USDC/));
  it("refuses a passed deadline", () => blocked({ ...honest, args: honest.args.map((a, i) => (i === 6 ? u64(SECONDS - 1) : a)) }, /deadline has passed/, { deadline: at(-1) }));
  it("refuses other rules than shown", () => blocked(honest, /rules differ/, { rulesHash: HASH }));

  it("refuses to use a group whose coin contract is not the known one", async () => {
    on("POST", /\/deposits$/, () => json(operation("DEPOSIT", honest, ratioConsent)));
    page("add", { assets: [{ asset: "USDC", contract: OTHER_CONTRACT }, { asset: "XLM", contract: TOKENS.XLM }] });
    await user().type(await screen.findByLabelText("USDC, at most"), "50");
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(false));
    await click("Continue");
    await user().click(screen.getByRole("checkbox", { name: /I own a share/ }));
    await click("Review");
    expect(await screen.findByText(/another contract for USDC/)).toBeTruthy();
    expect(passkey).not.toHaveBeenCalled();
  });

  it("takes one coin and no other in a one-coin group, and refuses amounts it cannot take exactly", async () => {
    page("add", { mode: "XLM_ONLY", baseAsset: "XLM" });
    const amount = await screen.findByLabelText("Amount in XLM");
    expect(screen.queryByLabelText("Amount in USDC")).toBeNull();
    await user().type(amount, "1.00000001");
    expect(amount.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("button", { name: "Review" }).hasAttribute("disabled")).toBe(true);
    expect(asked.some((a) => a.path.includes("amountAtoms=100000001"))).toBe(false);
    // No share of the group is claimed for it, until what is typed can be taken exactly.
    expect(sheet().querySelector(".money-big")!.textContent).toBe("0%of the group");
    await user().clear(amount);
    await user().type(amount, "1.0000001");
    await waitFor(() => expect(asked.some((a) => a.path.includes("asset=XLM&amountAtoms=10000001"))).toBe(true));
    await waitFor(() => expect(screen.getByRole("button", { name: "Review" }).hasAttribute("disabled")).toBe(false));
  });

  it("offers nothing new while the group is paused or deposits are off, and says leaving works", async () => {
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: { ...active, paused: true }, proposal: null }));
    page("add");
    expect(await screen.findByText(/group is paused/)).toBeTruthy();
    cleanup();
    page("add", { newDepositsEnabled: false });
    expect(await screen.findByText(/switched off/)).toBeTruthy();
  });
});

describe("withdrawals", () => {
  const base = {
    requestId: OP, member: MEMBER, mine: true, state: "OPEN" as const, reason: null, sharesAtoms: "1000", minUsdcAtoms: "0", minXlmAtoms: "0",
    deadline: at(86_400), amounts: [{ asset: "USDC" as const, status: "WAITING" as const, atoms: "1" }, { asset: "XLM" as const, status: "WAITING" as const, atoms: "1" }],
    setAside: null, txHash: null, updatedAt: at(0),
  };
  const part = (a: "PAID" | "WAITING" | "UNKNOWN", b: "PAID" | "WAITING" | "UNKNOWN") => [{ ...base.amounts[0]!, status: a }, { ...base.amounts[1]!, status: b }];
  it.each([
    ["Queued", base],
    ["Partly paid", { ...base, amounts: part("PAID", "WAITING") }],
    ["Paid", { ...base, state: "PAID" as const, amounts: part("PAID", "PAID") }],
    ["Unknown", { ...base, state: "PAID" as const, amounts: part("PAID", "UNKNOWN") }],
    ["Unknown", { ...base, reason: "TRANSACTION_UNRESOLVED" as const }],
    ["Expired", { ...base, deadline: at(-1) }],
    ["Not queued yet", { ...base, state: "PREPARED" as const }],
    ["Closed", { ...base, state: "CLOSED" as const }],
  ])("reads as %s", (label, w) => expect(withdrawalState(w, NOW).label).toBe(label));

  it.each([
    ["CLOSED", "not known whether paid"], ["CANCELLED", "not paid"], ["DROPPED", "not paid"],
  ] as const)("says nothing is still waiting in the details of a %s withdrawal", async (state, words) => {
    on("GET", /\/withdrawals$/, () => json({ withdrawals: [{ ...base, state, amounts: [base.amounts[0]!, { ...base.amounts[1]!, atoms: null }] }] }));
    page("money");
    const card = await screen.findByRole("article", { hidden: true });
    const row = (coin: string) => [...card.querySelectorAll("dt")].find((dt) => dt.textContent === coin)!.nextElementSibling!.textContent;
    expect(row("USDC")).toBe(words);
    expect(row("XLM")).toBe(words);
    expect(card.textContent).not.toMatch(/waiting|now about|fixed when paid/);
  });

  it("lets the member bring back what is lent and cancel, and shows each coin", async () => {
    on("GET", /\/withdrawals$/, () => json({ withdrawals: [{ ...base, reason: "MEMBER_UNWIND_NEEDED" }] }));
    on("POST", /\/unwind$/, () => json(operation("ASSET_UNWIND", { ...treeOf("unwind_for_exit"), args: [address(MEMBER), bytes(OP), address(POOL), u32(0)] })));
    page("money");
    expect((await screen.findByRole("article")).textContent).toContain("about 0.0000001 USDC and about 0.0000001 XLM");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    await click(/Bring back USDC/);
    await enabled();
    expect(posted(/unwind$/)[0]!.body).toEqual({ pool: POOL, asset: "USDC" });
  });
});

const typed = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;
const figures = () => sheet().querySelector(".money-get")!.textContent;
const held = (usdc: string, xlm: string, over: Record<string, unknown> = {}) => on("GET", /\/balances$/, () => {
  const b = balances();
  return json({ ...b, assets: [{ ...b.assets[0]!, heldAtoms: usdc, cashAtoms: usdc, inPoolsAtoms: "0" }, { ...b.assets[1]!, heldAtoms: xlm, cashAtoms: xlm }], ...over });
});

describe("the sums", () => {
  it("cuts a part of the free shares and never goes above them", () => {
    expect(partShares(3n, 50)).toBe(1n);
    expect(partShares(1n, 99)).toBe(0n);
    expect(partShares(170_141_183_460_469_231_731_687_303_715_884_105_727n, 100)).toBe(170_141_183_460_469_231_731_687_303_715_884_105_727n);
  });
  it("fills the other coin rounded up, and not where there is no proportion", () => {
    const b = balances() as never as Parameters<typeof followAtoms>[0];
    expect(followAtoms(b, "USDC", 1n)).toBe(4n);
    expect(followAtoms(b, "XLM", 1n)).toBe(1n);
    expect(followAtoms({ ...b!, totalShares: "0" }, "USDC", 1n)).toBeNull();
    expect(followAtoms(null, "USDC", 1n)).toBeNull();
  });
  it("leaves a given-up part out, and says nothing where it cannot tell", () => {
    const b = balances() as never as NonNullable<Parameters<typeof payout>[1]>;
    const claim = [100_000_000n, 400_000_000n] as const;
    const pool = { kind: "Pool" as const, pool: POOL, coin: "USDC" as const };
    expect(payout(claim, b, 100_000_000n, [])).toEqual([100_000_000n, 400_000_000n]);
    expect(payout(claim, b, 100_000_000n, [pool])).toEqual([60_000_000n, 400_000_000n]);
    expect(payout(claim, b, 100_000_000n, [pool, { kind: "Free", coin: "USDC" }])).toEqual([0n, 400_000_000n]);
    // The whole cash of XLM given up leaves nothing of it.
    expect(payout(claim, b, 100_000_000n, [{ kind: "Free", coin: "XLM" }])).toEqual([100_000_000n, 0n]);
    const two = { ...b, positions: [...b.positions, { pool: OTHER_CONTRACT, asset: "USDC" as const }] };
    expect(payout(claim, two, 100_000_000n, [pool])).toEqual([null, 400_000_000n]);
    expect(payout(claim, null, 100_000_000n, [pool])).toEqual([null, 400_000_000n]);
  });
});

describe("taking out a part", () => {
  it("starts at half, and asks the server about exactly that many shares", async () => {
    page("money");
    await takeOut();
    expect(await screen.findByText("50%")).toBeTruthy();
    await waitFor(() => expect(asked.some((a) => a.path.endsWith("exit-preview?sharesAtoms=50000000"))).toBe(true));
  });

  it("leaves a given-up pool out of the figures and of the lowest amounts, and names it in what is signed", async () => {
    on("GET", /\/exit-preview/, () => json({ sharesAtoms: "100000000", claim: { usdcAtoms: "100000000", xlmAtoms: "400000000" } }));
    const short = balances();
    on("GET", /\/balances$/, () => json({ ...short, assets: short.assets.map((a) => (a.asset === "USDC" ? { ...a, reservedExitAtoms: a.cashAtoms } : a)) }));
    page("money");
    await takeOut();
    await all();
    await waitFor(() => expect(figures()).toContain("10"));
    await click("More options");
    await click("Give up a stuck part");
    await user().click(screen.getByRole("checkbox", { name: /^Give up your part of the USDC in lending pool/ }));
    expect(sheet().textContent).toContain("You can't get it back.");
    expect(figures()).toBe("You get about6USDC40XLM");
    await click("Review");
    await waitFor(() => expect(posted(/exits$/)).toHaveLength(1));
    expect(sheet().textContent).toMatch(/You give up your part of the USDC in lending pool [^:]+: about 4 USDC\./);
    expect(posted(/exits$/)[0]!.body).toEqual({
      sharesAtoms: "100000000", minUsdcAtoms: "59400000", minXlmAtoms: "396000000", forfeit: [{ leg: "POOL", pool: POOL, asset: "USDC" }],
    });
  });

  it("goes back from the approval without having signed or sent anything", async () => {
    await exit();
    await enabled();
    await click("Back");
    expect(await screen.findByRole("radio", { name: "All" })).toBeTruthy();
    expect(passkey).not.toHaveBeenCalled();
    expect(posted(/signature$/)).toEqual([]);
  });

  it("queues it when cash is free, and never calls that paid", async () => {
    page("money");
    await takeOut();
    await all();
    await user().click(screen.getByRole("radio", { name: "When cash is free" }));
    await screen.findByText("You get about");
    await click("Review");
    await waitFor(() => expect(posted(/withdrawals$/)).toHaveLength(1));
    expect(posted(/withdrawals$/)[0]!.body).toMatchObject({ sharesAtoms: "100000000", deadlineSeconds: 604_800 });
    expect(screen.getByText("Paid").parentElement!.textContent).toContain("It is not a payment yet.");
  });
});

describe("when something goes wrong at the passkey or at the server", () => {
  it.each([
    ["the passkey is refused", () => passkey.mockRejectedValue(new DOMException("no", "NotAllowedError"))],
    ["the passkey is cancelled", () => passkey.mockResolvedValue(null)],
  ])("sends nothing when %s, and can be tried again", async (_name, set) => {
    await exit();
    await enabled();
    set();
    await click("Approve with passkey");
    await waitFor(() => expect(passkey).toHaveBeenCalledTimes(1));
    await enabled();
    expect(posted(/signature$/)).toEqual([]);
    expect(screen.queryByRole("heading", { name: "Confirmed" })).toBeNull();
  });

  it("says why the server refused", async () => {
    await exit();
    await enabled();
    on("POST", /\/signature$/, () => json({ error: { code: "REQUEST_INVALID", field: "InsufficientLiquidity", requestId: "r1" } }, 400));
    await click("Approve with passkey");
    expect((await within(sheet()).findByRole("alert")).textContent).toContain("You can queue the withdrawal instead.");
  });

  it("signs nothing while offline", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await exit();
    expect(await screen.findByText(/You are offline/)).toBeTruthy();
    expect((await approveButton()).hasAttribute("disabled")).toBe(true);
  });
});

describe("what cannot be read, and what is nothing", () => {
  it("says Not known, never 0, when the balances cannot be read", async () => {
    on("GET", /\/balances$/, () => refusal("READ_UNAVAILABLE", 503));
    page("money");
    await screen.findByRole("alert");
    expect(document.querySelector(".money-orb")!.textContent).toBe("Not knownUSDC in the groupNot knownXLM in the group");
    expect(document.querySelector(".money-yours strong")!.textContent).toBe("Not known");
  });

  it("shows 0 for a group with nothing in it", async () => {
    held("0", "0", { totalShares: "0", positions: [], me: { sharesAtoms: "0", lockedSharesAtoms: "0", claim: { usdcAtoms: "0", xlmAtoms: "0" } } });
    page("money");
    await waitFor(() => expect(document.querySelector(".money-orb")!.textContent).toBe("0USDC in the group0XLM in the group"));
    expect(document.querySelector(".money-yours")!.textContent).toContain("0%");
  });

  it("writes very large and very small amounts in full", async () => {
    held("123456789012345678", "1");
    page("money");
    await waitFor(() => expect(document.querySelector(".money-orb")!.textContent).toContain("12,345,678,901.2345678"));
    expect(document.querySelector(".money-orb")!.textContent).toContain("0.0000001");
  });

  it.each([["USDC_ONLY", "USDC", "XLM"], ["XLM_ONLY", "XLM", "USDC"]] as const)("a %s group shows only its coin", async (mode, coin, other) => {
    page("money", { mode, baseAsset: coin });
    await screen.findByText("Where it is");
    expect(document.querySelector(".money-orb")!.textContent).toContain(coin);
    expect(document.querySelector(".money-orb")!.textContent).not.toContain(other);
    expect(document.querySelector(".money-yours")!.textContent).not.toContain(other);
  });
});

describe("the two coins of a deposit", () => {
  it("fills in the other coin from either side, and clears it with the typed one", async () => {
    page("add");
    await screen.findByLabelText("USDC, at most");
    await screen.findByText("Where it is");
    await user().type(screen.getByLabelText("XLM, at most"), "8");
    expect(typed("USDC, at most")).toBe("2");
    await user().clear(screen.getByLabelText("XLM, at most"));
    expect(typed("USDC, at most")).toBe("");
  });

  it("fills nothing in a group with nothing in it, and says both go in together", async () => {
    held("0", "0", { totalShares: "0", positions: [] });
    page("add");
    await screen.findByText("Where it is");
    await user().type(screen.getByLabelText("USDC, at most"), "5");
    expect(typed("XLM, at most")).toBe("");
    expect(screen.getByText("This group takes both coins together")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(true);
  });

  it("offers one coin at a price only where the group has turned it on", async () => {
    page("add");
    await screen.findByLabelText("USDC, at most");
    expect(screen.queryByRole("radio", { name: "USDC only" })).toBeNull();
    cleanup();
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: { ...active, price: { ...active.price!, pricedDeposit: true } }, proposal: null }));
    page("add", { pricedDepositDeployed: true });
    await user().click(await screen.findByRole("radio", { name: "USDC only" }));
    expect(screen.queryByLabelText("Amount in XLM")).toBeNull();
    expect(screen.getByLabelText("Amount in USDC")).toBeTruthy();
  });

  it.each([
    ["the rules have ended", { expiresAt: at(-1) }, /rules have expired/],
    ["the reader is not in them", { members: [] }, /not in the group's signed rules/],
  ])("adds nothing when %s", async (_name, over, words) => {
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: { ...active, ...over }, proposal: null }));
    page("add");
    expect(await screen.findByText(words)).toBeTruthy();
    expect(screen.queryByLabelText("USDC, at most")).toBeNull();
  });
});

describe("the money page after something signed here took effect", () => {
  const took = (finality: "PENDING" | "CONFIRMED", ledger?: number) => act(() => track({
    operationId: sent.operationId, groupId: sent.groupId, kind: "REDEEM_IN_KIND", subject: "Leave the group's money", executionId: null,
    transaction: finality === "CONFIRMED" ? { finality, state: "CONFIRMED", txHash: HASH, ledger: ledger ?? null } : { finality, state: "SUBMITTED", txHash: HASH }, at: at(0),
  }));
  const updating = () => screen.queryByText("Updating the figures…");

  it("shows no figure read before that ledger, and reads again until one from it answers", async () => {
    page("money");
    await screen.findByText("10%");
    took("CONFIRMED", 1300);
    expect(updating()).toBeTruthy();
    expect(screen.queryByText("10%")).toBeNull();
    expect(document.body.textContent).not.toContain("Leaving now");
    expect(screen.queryByText(/Estimated value of everything/)).toBeNull();
    expect((screen.getByRole("button", { name: /USDC: …/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Take out" }).hasAttribute("disabled")).toBe(false);
    on("GET", /\/balances$/, () => json({ ...balances(), ledger: 1300 }));
    await waitFor(() => expect(updating()).toBeNull(), { timeout: 4000 });
    expect(screen.getByText("10%")).toBeTruthy();
  });

  it("says not known when the newer reading cannot be had", async () => {
    page("money");
    await screen.findByText("10%");
    on("GET", /\/balances$/, () => refusal("READ_UNAVAILABLE", 503));
    took("CONFIRMED", 1300);
    await waitFor(() => expect(screen.getAllByText("Not known").length).toBeGreaterThan(0), { timeout: 4000 });
    expect(updating()).toBeNull();
    expect(screen.queryByText("10%")).toBeNull();
  });

  it.each([
    ["has not ended", "PENDING", undefined],
    ["took effect before the reading", "CONFIRMED", 1234],
  ] as const)("keeps the figures while what was signed %s", async (_name, finality, ledger) => {
    page("money");
    await screen.findByText("10%");
    took(finality, ledger);
    expect(updating()).toBeNull();
    expect(screen.getByText("10%")).toBeTruthy();
  });
});
