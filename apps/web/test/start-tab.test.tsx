// @vitest-environment jsdom
/** LOCAL_UNIT. Getting started: from a group just made to the first money, and every way a step can stop. */
import { createHash } from "node:crypto";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { BLEND_POOL } from "../../../plugins/blend/src/pins.ts";
import { NODE_URL } from "../src/lib/chain-read.ts";
import { REVIEWED_POOL_CODE } from "../src/views/group/start/pools.ts";
import { GroupView, type Tab } from "../src/views/Group.tsx";
import type { PeopleLive } from "../src/lib/usePeople.ts";
import { address, assetNodeEntries, bytes, HOLDER, instanceEntryXdr, MEMBER, OTHER_CONTRACT, POOL, treeOf, u32 } from "./asset-groups-fixtures.ts";
import { firstParams, map, vec } from "./asset-groups-terms-fixtures.ts";
import { GROUP, json, OTHER, refusal } from "./helpers.ts";
import {
  ME, BO, HASH, SOURCES, active, asked, group, on, passkey, posted, proposalOperation, sent, transaction, user, useScreens, version, operation,
} from "./asset-groups-screens-kit.tsx";
import { setReviewedPools } from "../src/lib/asset-groups-terms.ts";
import { TOKENS } from "../src/lib/pins.ts";
import { readTerms } from "../src/lib/asset-groups-terms.ts";
import { examplePrivate, exampleOn } from "../src/lib/private/examples.ts";
import { PrivateContext } from "../src/views/private/context.ts";

// The server's digest, which the fixtures use, opens the database migrations on import: a browser-like run cannot.
vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
// In a browser-like run bytes come from two realms, and the Stellar SDK accepts only one: use Node's for both.
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

useScreens();
/** The public node's answer, with the pool running this code. */
const poolRuns = (code: string) => on("POST", new RegExp(`^${NODE_URL.replaceAll(".", "\\.")}`), () => {
  const node = assetNodeEntries();
  node.result.entries.push({ xdr: instanceEntryXdr(POOL, code, []) });
  return json(node);
});
/** The call that approves one listed version. */
const treeOfApprove = (hash: string) => { const tree = treeOf("approve"); return { ...tree, args: [tree.args[0]!, bytes(hash)] }; };
beforeEach(() => { vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockImplementation(function (this: HTMLElement) { return this.parentElement; }); });
afterEach(() => { localStorage.clear(); vi.restoreAllMocks(); });
// The pool these tests lend to stands on the list in place of the real one.
beforeEach(() => setReviewedPools([{ pool: POOL, codeHash: REVIEWED_POOL_CODE, coins: [TOKENS.USDC, TOKENS.XLM] }]));
afterEach(() => setReviewedPools(null));

const member = (userId: string, displayName: string, smartAccount: string | null, role = "MEMBER") => ({ userId, displayName, smartAccount, role });
const ada = member(ME, "Ada", MEMBER, "CREATOR");
const bo = member(BO, "Bo", HOLDER);
const detail = (id: string, ...members: ReturnType<typeof member>[]) => () => json({ group: { id, chainGroupId: HASH, name: "Flat", createdBy: ME }, members });
const notStarted = (id: string) => group({ groupId: id, status: "NOT_STARTED", mode: null, baseAsset: null, interfaceVersion: null, registryVersion: null, assets: [], founders: [], contracts: [] });
const view = (tab: Tab = "vault", id = GROUP, people?: PeopleLive) => <GroupView groupId={id} tab={tab} me={ME} onAccessLost={() => {}} open={() => () => {}} {...(people ? { people } : {})} />;
const button = (name: string | RegExp) => screen.findByRole("button", { name });
const click = async (name: string | RegExp) => user().click(await button(name));
const text = () => document.body.textContent ?? "";
const balances = (over: Record<string, unknown> = {}) => json({
  groupId: GROUP, ledger: 1, mode: "MIXED", baseAsset: "USDC", totalShares: "0", lockedShares: "0",
  assets: [{ asset: "USDC", heldAtoms: "0", cashAtoms: "0", reservedExitAtoms: "0", inPoolsAtoms: "0" }, { asset: "XLM", heldAtoms: "0", cashAtoms: "0", reservedExitAtoms: "0", inPoolsAtoms: "0" }],
  positions: [], me: { sharesAtoms: "0", lockedSharesAtoms: "0", claim: { usdcAtoms: "0", xlmAtoms: "0" } }, value: { status: "UNAVAILABLE", asset: "USDC", reason: "no price", prices: [] }, ...over,
});
const terms = (activeRules: unknown, proposal: unknown = null) => on("GET", /\/terms$/, () => json({ vault: SOURCES, active: activeRules, proposal }));
const unsigned = (who: string[] = [MEMBER, HOLDER], over: Record<string, unknown> = {}) =>
  version(1, { members: [{ address: MEMBER, userId: ME, approved: !who.includes(MEMBER) }, { address: HOLDER, userId: BO, approved: !who.includes(HOLDER) }], ...over });
const keys = (path: RegExp) => (fetch as unknown as Mock).mock.calls.filter(([url, init]) => path.test(String(url)) && (init as RequestInit)?.method === "POST")
  .map(([, init]) => ((init as RequestInit).headers as Record<string, string>)["idempotency-key"]);

/** The server's reviewed list, with or without the pool in it. */
const listedPools = (listed: boolean) => json({ coins: [{ asset: "USDC", pools: listed
  ? [{ pool: POOL, name: "Blend lending pool", coin: POOL, codeHash: BLEND_POOL.wasmHash, takesDeposits: true }] : [] }] });

describe("setting up", () => {
  const coins = (mode: string) => localStorage.setItem(`sync.asset-setup:${OTHER}`, JSON.stringify({ mode }));
  const serve = (...members: ReturnType<typeof member>[]) => {
    on("GET", /\/asset-vault$/, () => json(notStarted(OTHER)));
    on("GET", /\/v1\/groups\/[^/]+$/, detail(OTHER, ...members));
  };
  const start = async () => { render(view("vault", OTHER)); await click("Set up the group"); };

  it("shows who will be a founder, says it cannot change, and sends exactly those once the maker says so", async () => {
    coins("XLM_ONLY");
    serve(ada, bo);
    on("POST", /\/asset-vault$/, () => json(group({ groupId: OTHER, status: "PENDING" })));
    await start();
    const list = await screen.findByRole("list", { name: "Founders" });
    await waitFor(() => expect(list.textContent).toContain("Bo"));
    expect(list.textContent).toContain("You");
    expect(text()).toContain("These people start the group. This can't change later.");
    expect(posted(/asset-vault/)).toHaveLength(0);
    await click("Yes, that's everyone");
    await screen.findByRole("heading", { name: "Ready to lock in?" });
    expect(text()).toContain("Coins and founders stay for good.");
    await click("Change");
    // The chosen coin's full meaning is said before anything is set up.
    expect(screen.getByRole("radio", { name: "XLM" })).toHaveProperty("checked", true);
    expect(text()).toContain("The value of your share in dollars moves with the price of XLM.");
    expect(text()).toContain("You cannot change this later.");
    expect(posted(/asset-vault/)).toHaveLength(0);
    await click("Set up");
    await waitFor(() => expect(posted(/asset-vault$/)).toHaveLength(1));
    expect(posted(/asset-vault$/)[0]!.body).toEqual({ mode: "XLM_ONLY", founderIds: [ME, BO] });
    await waitFor(() => expect(localStorage.getItem(`sync.asset-setup:${OTHER}`)).toBeNull());
  });

  it("sends adding one coin at a price only when it was ticked", async () => {
    coins("MIXED");
    serve(ada, bo);
    on("POST", /\/asset-vault$/, () => json(group({ groupId: OTHER, status: "PENDING" })));
    await start();
    await click("Yes, that's everyone");
    await click("More options");
    await user().click(screen.getByRole("checkbox", { name: /Allow adding one coin alone/ }));
    await click("Set up");
    await waitFor(() => expect(posted(/asset-vault$/)).toHaveLength(1));
    expect(posted(/asset-vault$/)[0]!.body).toEqual({ mode: "MIXED", founderIds: [ME, BO], allowPricedDeposit: true });
  });

  it("goes on with nothing while someone has no wallet", async () => {
    coins("MIXED");
    serve(ada, member(BO, "Bo", null));
    await start();
    await screen.findByText((_, el) => el?.tagName === "P" && /Bo needs a wallet first/.test(el.textContent!));
    expect((await button("Yes, that's everyone")).hasAttribute("disabled")).toBe(true);
    expect(posted(/asset-vault/)).toHaveLength(0);
  });

  it("offers to wait for someone invited, or to go on without them", async () => {
    coins("MIXED");
    serve(ada, bo);
    const person = { userId: "dddddddd-1111-4111-8111-dddddddddddd", username: "noor", displayName: "Noor", photo: null };
    const people = { data: { contacts: [], received: [], sent: [], groupInvitations: [], sentInvitations: [{ invitationId: "1", groupId: OTHER, groupName: "Flat", person, createdAt: "2026-12-25T10:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z" }] }, error: null, loading: false, reload: () => {} } as unknown as PeopleLive;
    render(view("vault", OTHER, people));
    await click("Set up the group");
    await screen.findByText("Noor");
    await click("Yes, that's everyone");
    expect(await screen.findByText(/is not in yet and won't be a founder/)).toBeTruthy();
    await click("Wait for Noor");
    expect(screen.queryByRole("heading", { name: "Ready to lock in?" })).toBeNull();
    await click("Yes, that's everyone");
    await click("Go on without Noor");
    expect(await screen.findByRole("heading", { name: "Ready to lock in?" })).toBeTruthy();
  });

  it("says in words that the members changed", async () => {
    coins("XLM_ONLY");
    serve(ada);
    on("POST", /\/asset-vault$/, () => json({ error: { code: "TERMS_MISMATCH", field: "founders", requestId: "r1" } }, 400));
    await start();
    await waitFor(async () => expect((await screen.findByRole("list", { name: "Founders" })).textContent).toContain("You"));
    await click("Yes, that's everyone");
    await click("Set up");
    await screen.findByText(/The members changed since you looked/);
    expect(text()).not.toContain("TERMS_MISMATCH");
  });

  it("asks again under the same key after an answer that never came", async () => {
    coins("XLM_ONLY");
    serve(ada);
    on("POST", /\/asset-vault$/, () => Promise.reject(new TypeError("Failed to fetch")));
    await start();
    await waitFor(async () => expect((await screen.findByRole("list", { name: "Founders" })).textContent).toContain("You"));
    await click("Yes, that's everyone");
    await click("Set up");
    await screen.findByRole("alert");
    await click("Set up");
    await waitFor(() => expect(keys(/asset-vault$/)).toHaveLength(2));
    expect(new Set(keys(/asset-vault$/)).size).toBe(1);
  });

  it("sends nothing while the browser is offline", async () => {
    coins("XLM_ONLY");
    serve(ada);
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await start();
    await waitFor(async () => expect((await screen.findByRole("list", { name: "Founders" })).textContent).toContain("You"));
    await click("Yes, that's everyone");
    expect((await button("Set up")).hasAttribute("disabled")).toBe(true);
    expect(text()).toContain("You are offline.");
  });

  it("tells another member who sets it up and offers them nothing", async () => {
    on("GET", /\/asset-vault$/, () => json(notStarted(OTHER)));
    on("GET", /\/v1\/groups\/[^/]+$/, () => json({ group: { id: OTHER, chainGroupId: HASH, name: "Flat", createdBy: BO, holds: "MIXED" }, members: [{ ...ada, role: "MEMBER" }, { ...bo, role: "CREATOR" }] }));
    render(view("vault", OTHER));
    expect(await screen.findByText((_, el) => el?.tagName === "P" && el.textContent === "Bo sets it up when everyone is in")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Set up|Deposit|Create/ })).toBeNull();
    expect(screen.getByRole("img", { name: "Step 1 of 3: Set up" })).toBeTruthy();
  });

  it("goes back a step with Escape and closes from the first", async () => {
    coins("XLM_ONLY");
    serve(ada);
    await start();
    await waitFor(async () => expect((await screen.findByRole("list", { name: "Founders" })).textContent).toContain("You"));
    await click("Yes, that's everyone");
    await screen.findByRole("heading", { name: "Ready to lock in?" });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(await screen.findByRole("heading", { name: "Is everyone here?" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("holds sixteen founders and very long names", async () => {
    coins("MIXED");
    const long = "Maximiliana Theodora Vanderbilt-Konstantinopolous of the Upper Valley";
    serve(ada, ...Array.from({ length: 15 }, (_, i) => member(`${String(i).padStart(8, "0")}-1111-4111-8111-000000000000`, i ? `Member ${i}` : long, MEMBER)));
    await start();
    await waitFor(async () => expect(within(await screen.findByRole("list", { name: "Founders" })).getAllByRole("listitem")).toHaveLength(16));
    expect(text()).toContain(long);
  });

  it("says a set-up that takes long is not lost, and continues it", async () => {
    on("GET", /\/asset-vault$/, () => json(group({ status: "PENDING" })));
    on("GET", new RegExp(`/v1/groups/${GROUP}$`), detail(GROUP, ada, bo));
    on("POST", /\/asset-vault$/, () => json(group({ status: "PENDING" })));
    render(view("vault"));
    await click("Continue setting up");
    expect(await screen.findByRole("heading", { name: "This is taking longer" })).toBeTruthy();
    await click("Check again");
    await waitFor(() => expect(posted(/asset-vault$/)).toHaveLength(1));
    expect(posted(/asset-vault$/)[0]!.body).toEqual({ mode: "MIXED" });
  });

  it.each(["activity", "members"] as const)("shows the step and the way on above %s", async (tab) => {
    coins("MIXED");
    serve(ada, bo);
    render(view(tab, OTHER));
    expect(await screen.findByRole("img", { name: "Step 1 of 3: Set up" })).toBeTruthy();
    await click(/Set up the group|Set this group up/);
    expect(await screen.findByRole("heading", { name: "Is everyone here?" })).toBeTruthy();
  });

  it("offers a group of the earlier kind to its maker on the members page only", async () => {
    serve(ada, bo);
    const shown = render(view("members", OTHER));
    expect(await button("Set this group up to hold USDC, XLM or both")).toBeTruthy();
    shown.rerender(view("activity", OTHER));
    await waitFor(() => expect(screen.queryByRole("button", { name: /Set this group up/ })).toBeNull());
  });

  it("offers it to nobody but the maker", async () => {
    serve({ ...ada, role: "MEMBER" }, { ...bo, role: "CREATOR" });
    render(view("members", OTHER));
    await screen.findByText("Bo");
    expect(screen.queryByRole("button", { name: /Set this group up|Set up the group/ })).toBeNull();
  });
});

describe("choosing and proposing the first rules", () => {
  const serve = (over: Parameters<typeof group>[0] = {}, members = [ada, bo]) => {
    on("GET", /\/asset-vault$/, () => json(group(over)));
    on("GET", new RegExp(`/v1/groups/${GROUP}$`), detail(GROUP, ...members));
    on("GET", /\/balances$/, () => balances());
    terms(null);
  };
  const toReview = async (choice: RegExp = /^Nothing/) => {
    await click("Choose the rules");
    await user().click(await screen.findByRole("radio", { name: choice }));
    await click("Continue");
    await screen.findByRole("heading", { name: "Your first rules" });
  };

  it("proposes rules under which the agent may do nothing, for exactly the founders", async () => {
    serve({ founders: [MEMBER] }, [ada, bo]);
    on("POST", /\/terms$/, () => json(proposalOperation(firstParams({ members: [MEMBER] }))));
    render(view());
    await toReview();
    expect(text()).toContain("The agent only holds the money");
    expect(text()).toContain("Everyone has to sign.");
    expect(passkey).not.toHaveBeenCalled();
    await click("Propose and sign");
    await waitFor(() => expect(posted(/terms$/)).toHaveLength(1));
    expect(posted(/terms$/)[0]!.body).toEqual({ memberIds: [ME], limits: {}, pools: [], periodSeconds: 86_400, approvalDays: 14, expiresDays: 365 });
    expect(await screen.findByText("Propose these rules? · 1 of 2")).toBeTruthy();
  });

  it("proposes nothing when the passkey is closed", async () => {
    serve();
    on("POST", /\/terms$/, () => json(proposalOperation(firstParams())));
    render(view());
    await toReview();
    await click("Propose and sign");
    passkey.mockRejectedValueOnce(Object.assign(new Error("closed"), { name: "NotAllowedError" }));
    await waitFor(async () => expect((await button("Approve with passkey")).hasAttribute("disabled")).toBe(false));
    await click("Approve with passkey");
    await waitFor(() => expect(passkey).toHaveBeenCalledTimes(1));
    await user().click(within(screen.getByRole("dialog", { name: "Propose the first rules" })).getByRole("button", { name: "Close" }));
    expect(await screen.findByText("Nothing was proposed.")).toBeTruthy();
    expect(posted(/signature$/)).toHaveLength(0);
  });

  it("fills in the rest of lending a little, with the pool on the server's reviewed list", async () => {
    serve();
    on("GET", /\/reviewed-pools$/, () => listedPools(true));
    on("POST", /\/terms$/, () => json(proposalOperation(firstParams())));
    render(view());
    await click("Choose the rules");
    await user().click(await screen.findByRole("radio", { name: /^Lend a little/ }));
    await screen.findByText("Blend lending pool");
    expect(text()).toContain("At most 1,000 USDC in all");
    poolRuns(BLEND_POOL.wasmHash);
    await click("Continue");
    expect(text()).toContain("May lend up to 30% of the USDC");
    expect(text()).toContain("At most 50 USDC at once, 100 a day, 1,000 while these rules last");
    expect(text()).toContain("Keeps at least 70% of the USDC in cash");
    expect(text()).toContain("Does nothing with XLM");
    await waitFor(async () => expect((await button("Propose and sign")).hasAttribute("disabled")).toBe(false));
    await click("Propose and sign");
    await waitFor(() => expect(posted(/terms$/)).toHaveLength(1));
    const body = posted(/terms$/)[0]!.body as { limits: Record<string, Record<string, unknown>>; pools: unknown; price: { pricedDeposit: boolean } };
    expect(body.limits.USDC).toMatchObject({ maxActionAtoms: "500000000", maxPeriodSpendAtoms: "1000000000", agentBudgetAtoms: "10000000000", minLiquidBps: 7000 });
    expect(body.limits.XLM).toMatchObject({ maxActionAtoms: "0", agentBudgetAtoms: "0" });
    expect(body.pools).toEqual([{ pool: POOL, asset: "USDC", maxExposureBps: 3000 }]);
    expect(body.price.pricedDeposit).toBe(false);
  });

  it("waits for a pool address where the server names none, and takes no other kind of address", async () => {
    serve();
    render(view());
    await click("Choose the rules");
    await user().click(await screen.findByRole("radio", { name: /^Lend a little/ }));
    expect((await button("Continue")).hasAttribute("disabled")).toBe(true);
    await click("Add");
    const field = screen.getByLabelText("Pool address");
    await user().type(field, "GABC");
    expect((await button("Use this pool")).hasAttribute("disabled")).toBe(true);
    await user().clear(field);
    await user().type(field, POOL);
    await click("Use this pool");
    expect((await button("Continue")).hasAttribute("disabled")).toBe(false);
  });

  it("cannot lend in a group that holds only XLM", async () => {
    serve({ mode: "XLM_ONLY" });
    render(view());
    await click("Choose the rules");
    expect(await screen.findByRole("radio", { name: /^Lend a little/ })).toHaveProperty("disabled", true);
    expect(text()).toContain("Lending a little is for USDC.");
  });

  it("keeps what was set one by one while going back, and shows it before the passkey", async () => {
    serve();
    render(view());
    await click("Choose the rules");
    await user().click(await screen.findByRole("radio", { name: /^Let me set it/ }));
    await click("Continue");
    await click("At once Nothing");
    await user().clear(screen.getByLabelText("Most in one action, USDC"));
    await user().type(screen.getByLabelText("Most in one action, USDC"), "92233720368.5477580");
    await click("More, Most in one action, USDC");
    expect(screen.getByLabelText("Most in one action, USDC")).toHaveProperty("value", "92233720378.547758");
    await click("Less, Most in one action, USDC");
    await user().clear(screen.getByLabelText("Most in one action, USDC"));
    await user().type(screen.getByLabelText("Most in one action, USDC"), "0.0000001");
    await click("Review");
    // One limit alone gives the agent nothing: it needs all three. The figure that was set stands among every rule.
    expect(await screen.findByText("The agent only holds the money")).toBeTruthy();
    await click("Read every rule");
    expect((await screen.findByRole("dialog", { name: "Every rule" })).textContent).toContain("0.0000001 USDC");
    await user().keyboard("{Escape}");
    await click("Back");
    expect(await screen.findByLabelText("Most in one action, USDC")).toHaveProperty("value", "0.0000001");
  });

  it("puts a server refusal about founders in words", async () => {
    serve();
    on("POST", /terms$/, () => json({ error: { code: "REQUEST_INVALID", field: "FirstRulesFounders", requestId: "r1" } }, 400));
    render(view());
    await toReview();
    await click("Propose and sign");
    await screen.findByText(/The first rules must list exactly the founders/);
    expect(text()).not.toContain("BadParams");
  });

  it("proposes none once a founder has left, and says why", async () => {
    serve({ founders: [MEMBER, OTHER_CONTRACT] });
    render(view());
    await screen.findByText(/One founder is no longer in this group/);
    expect(screen.queryByRole("button", { name: "Choose the rules" })).toBeNull();
  });

  it("tells a founder who did not make the group that the maker is choosing", async () => {
    serve({}, [{ ...ada, role: "MEMBER" }, { ...bo, role: "CREATOR" }]);
    render(view("mandate"));
    expect(await screen.findByText((_, el) => el?.tagName === "P" && el.textContent === "Bo is choosing the first rules")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "No rules yet" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Choose the rules" })).toBeNull();
  });

  it("says the rules cannot be read rather than that there are none", async () => {
    serve();
    on("GET", /\/terms$/, () => refusal("INTERNAL", 500));
    render(view());
    await waitFor(() => expect(text()).not.toContain("Reading the group"), { timeout: 3000 });
    expect(screen.queryByRole("button", { name: "Choose the rules" })).toBeNull();
  });
});

describe("signing and opening", () => {
  const serve = (proposal: unknown, members = [ada, bo]) => {
    on("GET", /\/asset-vault$/, () => json(group()));
    on("GET", new RegExp(`/v1/groups/${GROUP}$`), detail(GROUP, ...members));
    on("GET", /\/balances$/, () => balances());
    terms(null, proposal);
  };
  const approving = (listed: ReturnType<typeof version>) => {
    on("POST", /\/approval$/, () => json(operation("MANDATE_APPROVAL", treeOfApprove(listed.hash))));
  };
  const ready = async () => waitFor(async () => expect((await button("Approve with passkey")).hasAttribute("disabled")).toBe(false));
  /** The reader signs last, from the Decisions tab. */
  const signLast = async () => {
    const listed = unsigned([MEMBER]);
    serve(listed);
    approving(listed);
    on("POST", /\/signature$/, () => { terms(null, unsigned([])); return json({ ...sent, transaction: transaction() }); });
    render(view("mandate"));
    await click("Sign");
    await ready();
    await click("Approve with passkey");
    await waitFor(() => expect(passkey).toHaveBeenCalledTimes(1));
    await click("Close");
  };
  /** The button is on the page for a moment before the start by itself, and closed while that one runs. */
  const finishAgain = async () => {
    await waitFor(async () => expect((await button("Finish opening")).hasAttribute("disabled")).toBe(false));
    await click("Finish opening");
  };

  it("shows the rules from the signed bytes on Decisions, with who has signed", async () => {
    serve(unsigned([MEMBER], { summary: "Server words that lie" }));
    render(view("mandate"));
    const lines = await screen.findByRole("list", { name: "The rules" });
    expect(lines.textContent).toContain("The agent only holds the money");
    expect(screen.getByRole("heading", { name: "First rules proposed" })).toBeTruthy();
    expect(text()).toContain("1 of 2 signed");
    expect(text()).not.toContain("Server words that lie");
    await click("Not now");
    expect(passkey).not.toHaveBeenCalled();
  });

  it("offers no signature for rules it cannot read from the bytes", async () => {
    serve({ ...unsigned([MEMBER]), paramsXdr: unsigned([MEMBER], {}).paramsXdr.replace(/.$/, "f") });
    render(view("mandate"));
    expect(await screen.findByText(/These rules cannot be read from what would be signed/)).toBeTruthy();
    expect((await button("Sign")).hasAttribute("disabled")).toBe(true);
  });

  it("leads from Money to the rules before signing, and shows who has signed", async () => {
    serve(unsigned([MEMBER]));
    render(view("vault"));
    expect(await screen.findByRole("heading", { name: "Waiting to open" })).toBeTruthy();
    expect(text()).toContain("1 of 2 signed");
    await click("Sign");
    expect(location.hash).toBe(`#/g/${GROUP}/mandate`);
    expect(passkey).not.toHaveBeenCalled();
  });

  it("asks the passkey once for the hash shown, and starts the rules by itself after the last signature", async () => {
    on("POST", /\/activation$/, () => json({ executionId: sent.executionId, transaction: transaction() }));
    await signLast();
    await waitFor(() => expect(posted(/activation$/)).toHaveLength(1));
    expect(passkey).toHaveBeenCalledTimes(1);
  });

  it("keeps Finish opening when the last step is refused, and sends it again only by the button", async () => {
    on("POST", /\/activation$/, () => refusal("CAPABILITY_UNAVAILABLE", 503));
    await signLast();
    await waitFor(() => expect(posted(/activation$/)).toHaveLength(1));
    await finishAgain();
    await waitFor(() => expect(posted(/activation$/)).toHaveLength(2));
  });

  it("keeps one key for a last step whose answer was lost", async () => {
    on("POST", /\/activation$/, () => Promise.reject(new TypeError("Failed to fetch")));
    await signLast();
    await waitFor(() => expect(keys(/activation$/)).toHaveLength(1));
    await finishAgain();
    await waitFor(() => expect(keys(/activation$/)).toHaveLength(2));
    expect(new Set(keys(/activation$/)).size).toBe(1);
  });

  it("says it does not know when the answer to a signature is lost, and asks again about the same one", async () => {
    const listed = unsigned([MEMBER]);
    serve(listed);
    approving(listed);
    on("POST", /\/signature$/, () => Promise.reject(new TypeError("Failed to fetch")));
    render(view("mandate"));
    await click("Sign");
    await ready();
    await click("Approve with passkey");
    expect(await screen.findByRole("heading", { name: "We don't know yet" })).toBeTruthy();
    await click("Ask for the result of this same request");
    await waitFor(() => expect(keys(/signature$/)).toHaveLength(2));
    expect(new Set(keys(/signature$/)).size).toBe(1);
    expect(passkey).toHaveBeenCalledTimes(1);
  });

  it("offers Finish opening to anyone who arrives after everyone signed, and activates that version", async () => {
    serve(unsigned([]));
    on("POST", /\/activation$/, () => json({ executionId: sent.executionId, transaction: transaction() }));
    render(view("vault"));
    expect(await screen.findByRole("heading", { name: "Everyone signed" })).toBeTruthy();
    expect(posted(/activation$/)).toHaveLength(0);
    await click("Finish opening");
    await waitFor(() => expect(posted(/activation$/)).toHaveLength(1));
    expect(asked.some((a) => a.path.includes(unsigned([]).hash))).toBe(true);
    expect(await screen.findByText("Confirming")).toBeTruthy();
    expect(text()).not.toContain("The group is open");
  });

  it("says the group is open only once the rules are in force", async () => {
    serve(null);
    terms(active);
    location.hash = `#/g/${GROUP}/members?start=wait`;
    render(view("members"));
    expect(await screen.findByRole("heading", { name: "The group is open" })).toBeTruthy();
    expect(text()).toContain("Nothing in it yet.");
    await click("Later");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("says the time to sign ran out, and lets the maker propose again", async () => {
    serve(unsigned([MEMBER, HOLDER], { approvalDeadline: "2001-01-01T00:00:00.000Z" }));
    render(view("vault"));
    expect(await screen.findByText("The time to sign ran out.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign" })).toBeNull();
    expect(screen.getByRole("button", { name: "Propose new rules" })).toBeTruthy();
  });

  it("offers no signature to someone who is not listed", async () => {
    serve(version(1, { members: [{ address: HOLDER, userId: BO, approved: false }] }));
    render(view("vault"));
    await click("See who signed");
    expect(await screen.findByText("You join by new rules once these are in force.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign" })).toBeNull();
  });
});

describe("any founder may propose the first rules", () => {
  const serve = (proposal: unknown) => {
    on("GET", /\/asset-vault$/, () => json(group()));
    on("GET", new RegExp(`/v1/groups/${GROUP}$`), detail(GROUP, { ...ada, role: "MEMBER" }, { ...bo, role: "CREATOR" }));
    on("GET", /\/balances$/, () => balances());
    terms(null, proposal);
  };

  it("gives a founder who did not make the group a second, quiet way", async () => {
    serve(null);
    on("POST", /\/terms$/, () => json(proposalOperation(firstParams())));
    render(view("mandate"));
    await click("Propose them yourself");
    await user().click(await screen.findByRole("radio", { name: /^Nothing/ }));
    await click("Continue");
    await click("Propose and sign");
    await waitFor(() => expect(posted(/terms$/)).toHaveLength(1));
    expect((posted(/terms$/)[0]!.body as { memberIds: string[] }).memberIds).toEqual([ME, BO]);
  });

  it("does the same when a proposal's time ran out", async () => {
    serve(unsigned([MEMBER, HOLDER], { approvalDeadline: "2001-01-01T00:00:00.000Z" }));
    render(view("vault"));
    await click("Propose them yourself");
    expect(await screen.findByRole("heading", { name: "What may the agent do?" })).toBeTruthy();
  });
});

describe("the first rules can always be thrown away, and nothing ends without a way on", () => {
  const PAST = { approvalDeadline: "2001-01-01T00:00:00.000Z" };
  const ada2 = { ...ada, role: "MEMBER" };
  const cy = member("cccccccc-1111-4111-8111-cccccccccccc", "Cy", OTHER_CONTRACT);
  const serve = (proposal: unknown, members = [ada, bo]) => {
    on("GET", /\/asset-vault$/, () => json(group()));
    on("GET", new RegExp(`/v1/groups/${GROUP}$`), detail(GROUP, ...members));
    on("GET", /\/balances$/, () => balances());
    terms(null, proposal);
  };

  it("throws an open proposal away with one passkey approval, and says nothing about a paused group", async () => {
    serve(unsigned([MEMBER]));
    on("POST", /\/discard$/, () => json(operation("PAUSE", treeOf("pause"))));
    render(view("mandate"));
    await click("Throw these rules away");
    const sheet = await screen.findByRole("dialog", { name: "Throw these rules away" });
    expect(sheet.textContent).toContain("After that nobody can use them. No money moves, and new rules can be proposed.");
    expect(sheet.textContent).not.toMatch(/paused|pause the group/i);
    await waitFor(async () => expect((await button("Approve with passkey")).hasAttribute("disabled")).toBe(false));
    await click("Approve with passkey");
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(1));
    // Its own request, naming the proposal on the screen: never the plain pause.
    expect(posted(/discard$/).map((r) => r.path)).toEqual([expect.stringMatching(new RegExp(`/terms/${unsigned([MEMBER]).hash}/discard$`))]);
    expect(posted(/pause$/)).toHaveLength(0);
  });

  describe("when the group moves while it is being thrown away", () => {
    const listed = () => unsigned([MEMBER]);
    const running = (paused: boolean) => ({ ...version(1), paused, agentRevoked: false, epoch: 1, activeSince: "2026-01-01T00:00:00.000Z" });
    const OPENED = "The group has opened meanwhile. Nothing was sent.";
    const GONE = "These rules are not the open proposal any more. Nothing was sent.";
    const openSheet = async (tab: Tab = "mandate") => {
      serve(listed());
      on("POST", /\/discard$/, () => json(operation("PAUSE", treeOf("pause"))));
      render(view(tab));
      await click("Throw these rules away");
      await waitFor(async () => expect((await button("Approve with passkey")).hasAttribute("disabled")).toBe(false));
    };
    const sheet = () => screen.getByRole("dialog", { name: "Throw these rules away" });
    const changes: [string, () => void, string][] = [
      ["the group opened", () => terms(running(false), null), OPENED],
      ["another proposal is open", () => terms(null, version(2)), GONE],
      ["the proposal is gone", () => terms(null, null), GONE],
    ];

    it.each(changes)("reads the ledger at the press, before the passkey: %s", async (_, change, said) => {
      await openSheet();
      change();
      await click("Approve with passkey");
      await waitFor(() => expect(sheet().textContent).toContain(said));
      expect(passkey).not.toHaveBeenCalled();
      expect(posted(/signature$/)).toHaveLength(0);
      expect(screen.queryByRole("button", { name: "Approve with passkey" })).toBeNull();
    });

    it.each(changes)("follows the page while it stands open: %s", async (_, change, said) => {
      await openSheet();
      change();
      await waitFor(() => expect(sheet().textContent).toContain(said), { timeout: 8000 });
      expect(screen.queryByRole("button", { name: "Approve with passkey" })).toBeNull();
    }, 12_000);

    it("stays on Members, where the group's opening takes getting started away", async () => {
      await openSheet("members");
      terms(running(false), null);
      await waitFor(() => expect(sheet().textContent).toContain(OPENED), { timeout: 8000 });
    }, 12_000);

    it("sends nothing when the ledger cannot be read at the press, and lets the member try again", async () => {
      await openSheet();
      on("GET", /\/terms$/, () => json({ error: { code: "READ_UNAVAILABLE", requestId: "r1" } }, 503));
      await click("Approve with passkey");
      await waitFor(() => expect(sheet().textContent).toContain("The rules could not be read just now. Nothing was sent."));
      expect(posted(/signature$/)).toHaveLength(0);
      expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    });

    const confirmed = async (after: () => void) => {
      await openSheet();
      on("POST", /\/signature$/, () => {
        after();
        return json({ ...sent, transaction: { finality: "CONFIRMED", state: "CONFIRMED", txHash: HASH, ledger: 9 } });
      });
      await click("Approve with passkey");
      await screen.findByRole("heading", { name: "Confirmed" });
    };

    it("says they are thrown away only when the ledger shows it", async () => {
      await confirmed(() => terms(null, null));
      await waitFor(() => expect(sheet().textContent).toContain("These rules are thrown away."));
    });

    it("says the group is paused when it opened just before, and never that the rules were thrown away", async () => {
      await confirmed(() => terms(running(true), null));
      await waitFor(() => expect(sheet().textContent).toContain("The group opened just before this, so it is paused now. Money can still be taken out. New signed rules start it again."));
      expect(text()).not.toContain("These rules are thrown away");
    });

    it("settles and says what is so when rules are in force and not paused", async () => {
      await confirmed(() => terms(running(false), null));
      await waitFor(() => expect(sheet().textContent).toContain("not paused"));
      expect(sheet().textContent).not.toContain("Reading what became of it…");
      expect(sheet().textContent).not.toContain("These rules are thrown away");
    });
  });

  type Who = "maker" | "another founder" | "not a founder";
  const members: Record<Who, ReturnType<typeof member>[]> = {
    maker: [ada, bo], "another founder": [ada2, { ...bo, role: "CREATOR" }], "not a founder": [ada2, { ...bo, role: "CREATOR" }, cy],
  };
  const rows: { phase: "no rules" | "signing" | "signed"; expired: boolean; who: Who; readable: boolean }[] = [];
  for (const phase of ["no rules", "signing", "signed"] as const) {
    for (const who of ["maker", "another founder", "not a founder"] as const) {
      for (const expired of phase === "no rules" ? [false] : [false, true]) {
        for (const readable of phase === "no rules" ? [true] : [true, false]) rows.push({ phase, expired, who, readable });
      }
    }
  }

  it.each(rows)("$phase, expired $expired, $who, readable $readable: a way on or a reason to wait", async ({ phase, expired, who, readable }) => {
    // "Not a founder": the reader joined after the set-up.
    const founders = who === "not a founder" ? [HOLDER, OTHER_CONTRACT] : [MEMBER, HOLDER];
    const listed = version(1, {
      ...(expired ? PAST : {}), ...(readable ? {} : { paramsXdr: "00" }),
      members: founders.map((address) => ({ address, userId: address === MEMBER ? ME : address === HOLDER ? BO : cy.userId, approved: phase === "signed" })),
    });
    on("GET", /\/asset-vault$/, () => json(group({ founders })));
    on("GET", new RegExp(`/v1/groups/${GROUP}$`), detail(GROUP, ...members[who]));
    on("GET", /\/balances$/, () => balances());
    terms(null, phase === "no rules" ? null : listed);
    render(view("vault"));
    await waitFor(() => expect(text()).toMatch(phase === "no rules" ? /no rules yet/i : expired ? /time to sign ran out/i : /Waiting to open|Everyone signed/));
    const can = (name: RegExp) => screen.queryByRole("button", { name }) !== null;
    const founder = who !== "not a founder";
    if (founder && phase !== "no rules") expect(can(/^Throw these rules away$/)).toBe(true);
    else expect(can(/Throw these rules away/)).toBe(false);
    if (phase === "no rules") {
      if (founder) expect(can(who === "maker" ? /^Choose the rules$/ : /^Propose them yourself$/)).toBe(true);
      else expect(text()).toContain("is choosing the first rules");
    } else if (expired) {
      expect(can(/^Finish opening$/)).toBe(false);
      if (founder) expect(can(who === "maker" ? /^Propose new rules$/ : /^Propose them yourself$/)).toBe(true);
      else expect(text()).toContain("A founder can propose new ones.");
    } else if (phase === "signed") expect(can(/^Finish opening$/)).toBe(true);
    else expect(can(founder ? /^Sign$/ : /^See who signed$/)).toBe(true);

    // Each way on is pressed: it has to lead somewhere, not only stand there.
    const back = async () => { location.hash = `#/g/${GROUP}/vault`; await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull()); };
    const choose = founder && (phase === "no rules" || expired);
    if (choose) {
      await click(who === "maker" ? (expired ? "Propose new rules" : "Choose the rules") : "Propose them yourself");
      expect(await screen.findByRole("heading", { name: "What may the agent do?" })).toBeTruthy();
      await back();
    } else if (!expired && phase === "signed") {
      on("POST", /\/activation$/, () => json({ executionId: sent.executionId, transaction: transaction() }));
      await click("Finish opening");
      // Rules this app cannot read are not put into effect by it, and it says so.
      if (readable) await waitFor(() => expect(posted(/activation$/)).toHaveLength(1));
      else await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("These are not the rules whose reference"));
    } else if (!expired && phase === "signing") {
      await click(founder ? "Sign" : "See who signed");
      if (founder) expect(location.hash).toBe(`#/g/${GROUP}/mandate`);
      else expect(await screen.findByRole("dialog", { name: "Who has signed" })).toBeTruthy();
      await back();
    }
    if (founder && phase !== "no rules" && !(phase === "signed" && !expired)) {
      await click("Throw these rules away");
      expect(await screen.findByRole("dialog", { name: "Throw these rules away" })).toBeTruthy();
    }
  });

  it("can still be thrown away while nobody knows whether the last step went through", async () => {
    serve(unsigned([]));
    on("POST", /\/activation$/, () => json({ executionId: sent.executionId, transaction: transaction() }));
    on("GET", /\/executions\//, () => json({ ...sent, kind: "X", transaction: { finality: "UNKNOWN", state: "UNKNOWN", txHash: HASH }, denialCode: null, effect: null, updatedAt: "2026-01-01T00:00:00.000Z" }));
    render(view("vault"));
    await click("Finish opening");
    await waitFor(() => expect(text()).toContain("We don't know yet whether the group opened."), { timeout: 8000 });
    await click("Throw these rules away");
    expect(await screen.findByRole("dialog", { name: "Throw these rules away" })).toBeTruthy();
  }, 12_000);
});

describe("somebody else proposes while yours is about to be signed", () => {
  const theirs = () => version(1, { members: [{ address: MEMBER, userId: ME, approved: false }, { address: HOLDER, userId: BO, approved: true }] });
  const SAID = "Somebody else has proposed rules meanwhile. Proposing yours would replace theirs and drop 1 signature.";
  const openSheet = async () => {
    on("GET", /\/asset-vault$/, () => json(group()));
    on("GET", new RegExp(`/v1/groups/${GROUP}$`), detail(GROUP, ada, bo));
    on("GET", /\/balances$/, () => balances());
    terms(null);
    on("POST", /\/terms$/, () => json(proposalOperation(firstParams())));
    on("POST", /\/signature$/, () => json({ ...sent, transaction: transaction() }));
    render(view("vault"));
    await click("Choose the rules");
    await user().click(await screen.findByRole("radio", { name: /^Nothing/ }));
    await click("Continue");
    await click("Propose and sign");
    await waitFor(async () => expect((await button("Approve with passkey")).hasAttribute("disabled")).toBe(false));
  };
  const sheet = () => screen.getByRole("dialog", { name: "Propose the first rules" });

  it("is said at the press, before the passkey, and goes on only after it was read", async () => {
    await openSheet();
    terms(null, theirs());
    await click("Approve with passkey");
    await waitFor(() => expect(sheet().textContent).toContain(SAID));
    expect(passkey).not.toHaveBeenCalled();
    expect(posted(/signature$/)).toHaveLength(0);
    await click("Try again");
    await waitFor(async () => expect((await button("Approve with passkey")).hasAttribute("disabled")).toBe(false));
    expect(sheet().textContent).toContain(SAID);
    await click("Approve with passkey");
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(1));
  });

  it("is said as soon as the page reads it, with the sheet open", async () => {
    await openSheet();
    terms(null, theirs());
    await waitFor(() => expect(sheet().textContent).toContain(SAID), { timeout: 8000 });
  }, 12_000);

  it("is not said of nothing", async () => {
    await openSheet();
    await click("Approve with passkey");
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(1));
    expect(text()).not.toContain("Somebody else has proposed");
  });
});

describe("the pool's code, for the one who signs second", () => {
  const rules = () => version(1, {
    members: [{ address: MEMBER, userId: ME, approved: false }, { address: HOLDER, userId: BO, approved: true }],
    pools: [{ pool: POOL, asset: "USDC", wasmHash: REVIEWED_POOL_CODE, maxExposureBps: 3000 }],
  }, { fields: { pools: vec([map({ pool: address(POOL), wasm_hash: bytes(REVIEWED_POOL_CODE), asset: u32(0), max_exposure_bps: u32(3000) })]) } });
  const openSheet = async (code: string | null) => {
    on("GET", /\/asset-vault$/, () => json(group()));
    on("GET", new RegExp(`/v1/groups/${GROUP}$`), detail(GROUP, ada, bo));
    on("GET", /\/balances$/, () => balances());
    terms(null, rules());
    if (code) poolRuns(code);
    on("POST", /\/approval$/, () => json(operation("MANDATE_APPROVAL", treeOfApprove(rules().hash))));
    on("POST", /\/signature$/, () => json({ ...sent, transaction: transaction() }));
    render(view("mandate"));
    await click("Sign");
    return await screen.findByRole("dialog", { name: "Sign the new rules" });
  };
  const approve = () => screen.getByRole("button", { name: "Approve with passkey" });
  const ready = () => waitFor(() => expect(approve().hasAttribute("disabled")).toBe(false), { timeout: 4000 });
  const NOT_KNOWN = "Whether this pool runs the code Sync reviewed is not known: it could not be read just now.";

  it("is looked at before the passkey", async () => {
    const sheet = await openSheet(REVIEWED_POOL_CODE);
    await waitFor(() => expect(sheet.textContent).toContain("It runs the code Sync reviewed."));
    await ready();
    await click("Approve with passkey");
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(1));
  });

  it("is not signed where the pool runs other code", async () => {
    const sheet = await openSheet("ab".repeat(32));
    await waitFor(() => expect(sheet.textContent).toContain("This pool does not run the code Sync reviewed"));
    expect(approve().hasAttribute("disabled")).toBe(true);
  });

  it("is said to be not known where the pool cannot be read, and signed only after that was read", async () => {
    const sheet = await openSheet(null);
    await waitFor(() => expect(sheet.textContent).toContain(NOT_KNOWN), { timeout: 8000 });
    expect(approve().hasAttribute("disabled")).toBe(true);
    await user().click(screen.getByRole("checkbox", { name: "I have read this and will sign without the check" }));
    await ready();
    await click("Approve with passkey");
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(1));
  }, 15_000);
});

describe("after Propose and sign", () => {
  const serve = (proposal: unknown = null) => {
    on("GET", /\/asset-vault$/, () => json(group()));
    on("GET", new RegExp(`/v1/groups/${GROUP}$`), detail(GROUP, ada, bo));
    on("GET", /\/balances$/, () => balances());
    terms(null, proposal);
  };
  const made = () => firstParams();
  const hashOfMade = () => createHash("sha256").update(Buffer.from(made().toXdr())).digest("hex");
  const listedAs = (hash: string) => version(1, { hash, paramsXdr: Buffer.from(made().toXdr()).toString("hex"), members: unsigned().members });
  /** Proposes, and closes the sheet while the proposal is still on its way. */
  const propose = async () => {
    on("POST", /\/terms$/, () => json(proposalOperation(made())));
    on("POST", /\/signature$/, () => json({ ...sent, transaction: transaction() }));
    await click("Choose the rules");
    await user().click(await screen.findByRole("radio", { name: /^Nothing/ }));
    await click("Continue");
    await click("Propose and sign");
    await waitFor(async () => expect((await button("Approve with passkey")).hasAttribute("disabled")).toBe(false));
    await click("Approve with passkey");
    await screen.findByRole("heading", { name: "Confirming" });
    await user().click(within(screen.getByRole("dialog", { name: "Propose the first rules" })).getByRole("button", { name: "Close" }));
  };

  it("says the proposal is on its way until the ledger lists it, also after a reload", async () => {
    serve();
    const shown = render(view());
    await propose();
    expect((await screen.findAllByRole("heading", { name: "Your proposal is on its way" })).length).toBeGreaterThan(0);
    expect(screen.queryByRole("heading", { name: "What may the agent do?" })).toBeNull();
    shown.unmount();
    location.hash = `#/g/${GROUP}/vault`;
    render(view());
    expect(await screen.findByRole("heading", { name: "Your proposal is on its way" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Choose the rules" })).toBeNull();
  });

  it("opens the second approval for a private member too, whose request the wallet makes", async () => {
    serve();
    on("POST", /\/terms$/, () => refusal("REQUEST_INVALID", 400, "PrivateMember"));
    on("POST", /\/approval$/, () => refusal("REQUEST_INVALID", 400, "PrivateMember"));
    const params = readTerms(() => new Uint8Array(made().toXdr()));
    const client = {
      prepareGroupCall: async (_: string, ask: { request: { action: string } }) => {
        const call = proposalOperation(made()) as unknown as Record<string, unknown>;
        const first = ask.request.action === "propose";
        return { call: { ...call, operationId: first ? call.operationId : "99999999-9999-4999-8999-999999999999" }, exact: [], terms: params, ...(first ? { proposes: hashOfMade() } : {}) };
      },
      sendGroupCall: async () => {},
    };
    const wallet = { ...examplePrivate(exampleOn), client: client as never };
    render(<PrivateContext.Provider value={wallet}>{view()}</PrivateContext.Provider>);
    await click("Choose the rules");
    await user().click(await screen.findByRole("radio", { name: /^Nothing/ }));
    await click("Continue");
    await click("Propose and sign");
    await click("Sign with private address");
    await screen.findByRole("heading", { name: "Confirming" });
    await user().click(within(screen.getByRole("dialog", { name: "Propose the first rules" })).getByRole("button", { name: "Close" }));
    terms(null, listedAs(hashOfMade()));
    expect(await screen.findByText("Sign these rules? · 2 of 2", undefined, { timeout: 6000 })).toBeTruthy();
  }, 15_000);

  it("says a proposal that failed did not go through, and offers to choose again", async () => {
    serve();
    render(view());
    await propose();
    on("GET", /\/executions\//, () => json({ ...sent, kind: "X", transaction: { finality: "FAILED", state: "FAILED", txHash: HASH, ledger: 9 }, denialCode: null, effect: null, updatedAt: "2026-01-01T00:00:00.000Z" }));
    expect((await screen.findAllByText("Your proposal did not go through.", undefined, { timeout: 6000 })).length).toBeGreaterThan(0);
  }, 12_000);

  const ledgerSays = (finality: "CONFIRMED" | "PENDING") => on("GET", /\/executions\//, () => json({ ...sent, kind: "X", transaction: { finality, state: finality === "CONFIRMED" ? "CONFIRMED" : "SUBMITTED", txHash: HASH, ...(finality === "CONFIRMED" ? { ledger: 9 } : {}) }, denialCode: null, effect: null, updatedAt: "2026-01-01T00:00:00.000Z" }));

  it("is over once the ledger took it and lists it no longer: thrown away or replaced", async () => {
    serve();
    render(view());
    await propose();
    ledgerSays("CONFIRMED");
    expect(await screen.findByRole("button", { name: "Choose the rules" }, { timeout: 8000 })).toBeTruthy();
    expect(text()).toContain("Your proposal was thrown away or replaced.");
    expect(screen.queryByRole("heading", { name: "Your proposal is on its way" })).toBeNull();
  }, 12_000);

  it("stays on its way while the ledger cannot be asked what it lists", async () => {
    serve();
    render(view());
    await propose();
    on("GET", /\/terms$/, () => json({ error: { code: "READ_UNAVAILABLE", requestId: "r1" } }, 503));
    ledgerSays("CONFIRMED");
    await new Promise((r) => setTimeout(r, 5000));
    expect(text()).not.toContain("thrown away or replaced");
    expect(screen.queryByRole("button", { name: "Choose the rules" })).toBeNull();
  }, 12_000);

  it("opens the second approval only for the very proposal just made", async () => {
    serve();
    render(view());
    await propose();
    on("POST", /\/approval$/, () => json(operation("MANDATE_APPROVAL", treeOfApprove(hashOfMade()))));
    terms(null, listedAs(hashOfMade()));
    expect(await screen.findByText("Sign these rules? · 2 of 2", undefined, { timeout: 6000 })).toBeTruthy();
  }, 12_000);

  it("shows another proposal as its own, to be read first", async () => {
    serve();
    render(view());
    await propose();
    terms(null, version(2, { members: unsigned().members }));
    expect(await screen.findByText("This is not the proposal you made. Read it before you sign.", undefined, { timeout: 6000 })).toBeTruthy();
    expect((await screen.findByRole("list", { name: "The rules" })).textContent).toContain("The agent only holds the money");
    expect(screen.queryByText(/Sign these rules\?/)).toBeNull();
  }, 12_000);

  it("opens nothing by itself for a proposal whose time has run out", async () => {
    serve();
    render(view());
    await propose();
    terms(null, { ...listedAs(hashOfMade()), approvalDeadline: "2001-01-01T00:00:00.000Z" });
    expect((await screen.findAllByText("The time to sign ran out.", undefined, { timeout: 6000 })).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Sign these rules\?/)).toBeNull();
  }, 12_000);
});

describe("a last step that the ledger refused", () => {
  const serve = () => {
    on("GET", /\/asset-vault$/, () => json(group()));
    on("GET", new RegExp(`/v1/groups/${GROUP}$`), detail(GROUP, ada, bo));
    on("GET", /\/balances$/, () => balances());
    terms(null, unsigned([]));
    on("POST", /\/activation$/, () => json({ executionId: sent.executionId, transaction: transaction() }));
  };
  const result = (finality: string, state: string) => on("GET", /\/executions\//, () => json({ ...sent, kind: "X", transaction: { finality, state, txHash: HASH, ...(finality === "FAILED" ? { ledger: 9 } : {}) }, denialCode: null, effect: null, updatedAt: "2026-01-01T00:00:00.000Z" }));

  it("says so and offers to finish opening again, under a new key", async () => {
    serve();
    result("FAILED", "FAILED");
    render(view("vault"));
    await click("Finish opening");
    expect(await screen.findByText("The last step did not go through.")).toBeTruthy();
    expect(screen.queryByText("Confirming")).toBeNull();
    await click("Finish opening");
    await waitFor(() => expect(posted(/activation$/)).toHaveLength(2));
    expect(new Set(keys(/activation$/)).size).toBe(2);
  });

  it("keeps a result nobody knows unknown, also after a reload, and sends nothing twice", async () => {
    serve();
    result("UNKNOWN", "UNKNOWN");
    const shown = render(view("vault"));
    await click("Finish opening");
    expect(await screen.findByText(/We don't know yet whether the group opened/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Finish opening" })).toBeNull();
    shown.unmount();
    render(view("vault"));
    expect(await screen.findByText(/We don't know yet whether the group opened/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Finish opening" })).toBeNull();
    expect(posted(/activation$/)).toHaveLength(1);
  });
});

describe("the pool that is filled in", () => {
  const toReview = async (code: string | null, listed = true) => {
    on("GET", /\/asset-vault$/, () => json(group()));
    on("GET", new RegExp(`/v1/groups/${GROUP}$`), detail(GROUP, ada, bo));
    on("GET", /\/balances$/, () => balances());
    on("GET", /\/reviewed-pools$/, () => listedPools(listed));
    terms(null);
    if (code) poolRuns(code);
    render(view());
    await click("Choose the rules");
    await user().click(await screen.findByRole("radio", { name: /^Lend a little/ }));
    if (!listed) {
      await click("Add");
      await user().type(screen.getByLabelText("Pool address"), POOL);
      await click("Use this pool");
    } else await screen.findByText("Blend lending pool");
    await click("Continue");
  };
  const propose = () => button("Propose and sign");

  it("holds pools to the same code as the server does", () => { expect(REVIEWED_POOL_CODE).toBe(BLEND_POOL.wasmHash); });

  it("is named before proposing, with its address on press and where it is from", async () => {
    await toReview(BLEND_POOL.wasmHash);
    expect(await screen.findByText("From Sync's list")).toBeTruthy();
    expect(text()).toContain("Blend lending pool");
    expect(text()).not.toContain(POOL);
    await click(`${POOL.slice(0, 4)}…${POOL.slice(-4)}`);
    expect(text()).toContain(POOL);
    await waitFor(async () => expect((await propose()).hasAttribute("disabled")).toBe(false));
  });

  it("says an address that was pasted is not from the list", async () => {
    await toReview(BLEND_POOL.wasmHash, false);
    expect(await screen.findByText("An address you added")).toBeTruthy();
    expect(text()).not.toContain("From Sync's list");
  });

  it("is not proposed when it runs other code than Sync reviewed", async () => {
    await toReview("77".repeat(32));
    expect(await screen.findByText("This pool does not run the code Sync reviewed, so it cannot be proposed.")).toBeTruthy();
    expect(text()).not.toContain("From Sync's list");
    expect((await propose()).hasAttribute("disabled")).toBe(true);
  });

  it("is not proposed while its code cannot be read", async () => {
    await toReview(null);
    expect(await screen.findByText("The pool's code could not be checked.")).toBeTruthy();
    expect((await propose()).hasAttribute("disabled")).toBe(true);
    poolRuns(BLEND_POOL.wasmHash);
    await click("Check again");
    await waitFor(async () => expect((await propose()).hasAttribute("disabled")).toBe(false));
  });
});

describe("choosing again on another device", () => {
  it("lets the maker choose again from the members page, and keeps the choice on the server", async () => {
    on("GET", /\/asset-vault$/, () => json(notStarted(OTHER)));
    on("GET", /\/v1\/groups\/[^/]+$/, () => json({ group: { id: OTHER, chainGroupId: HASH, name: "Flat", createdBy: ME, holds: "MIXED" }, members: [ada, bo] }));
    on("POST", /\/holds$/, () => json({ id: OTHER, chainGroupId: HASH, name: "Flat", createdBy: ME, holds: "XLM_ONLY" }));
    render(view("members", OTHER));
    await click("Set up the group");
    await waitFor(async () => expect((await screen.findByRole("list", { name: "Founders" })).textContent).toContain("Bo"));
    await click("Yes, that's everyone");
    await click("Change");
    await user().click(screen.getByRole("radio", { name: "XLM" }));
    await waitFor(() => expect(asked.filter((a) => /\/holds$/.test(a.path))).toHaveLength(1));
    expect(asked.find((a) => /\/holds$/.test(a.path))!.body).toEqual({ holds: "XLM_ONLY" });
  });
});

/** A name is its member's own text: letters that run the other way must not take the sentence round them. */
describe("names written by members", () => {
  const ODD = "\u202eKcab";
  const loose = () => {
    const found: string[] = [];
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walk.nextNode(); node; node = walk.nextNode()) {
      if (node.textContent!.includes(ODD) && !node.parentElement!.closest("bdi")) found.push(node.parentElement!.textContent!);
    }
    return found;
  };
  const named = () => expect(text()).toContain(ODD);
  const other = [{ ...ada, role: "MEMBER" }, { ...bo, role: "CREATOR", displayName: ODD }];

  it("isolates them while the group is being set up", async () => {
    on("GET", /\/asset-vault$/, () => json(notStarted(OTHER)));
    on("GET", /\/v1\/groups\/[^/]+$/, () => json({ group: { id: OTHER, chainGroupId: HASH, name: "Flat", createdBy: BO, holds: "MIXED" }, members: other }));
    render(view("vault", OTHER));
    await screen.findByText(/sets it up when everyone is in/);
    named();
    expect(loose()).toEqual([]);
  });

  it("isolates them in the questions before setting up", async () => {
    on("GET", /\/asset-vault$/, () => json(notStarted(OTHER)));
    on("GET", /\/v1\/groups\/[^/]+$/, detail(OTHER, ada, { ...bo, displayName: ODD, smartAccount: null }));
    const person = { userId: "dddddddd-1111-4111-8111-dddddddddddd", username: "noor", displayName: `${ODD} too`, photo: null };
    const people = { data: { contacts: [], received: [], sent: [], groupInvitations: [], sentInvitations: [{ invitationId: "1", groupId: OTHER, groupName: "Flat", person, createdAt: "2026-12-25T10:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z" }] }, error: null, loading: false, reload: () => {} } as unknown as PeopleLive;
    localStorage.setItem(`sync.asset-setup:${OTHER}`, JSON.stringify({ mode: "MIXED" }));
    render(view("vault", OTHER, people));
    await click("Set up the group");
    await screen.findByText(/needs a wallet first/);
    named();
    expect(loose()).toEqual([]);
  });

  it("isolates them while the rules are chosen, on the tab and in every rule", async () => {
    on("GET", /\/asset-vault$/, () => json(group()));
    on("GET", new RegExp(`/v1/groups/${GROUP}$`), detail(GROUP, ...other));
    on("GET", /\/balances$/, () => balances());
    terms(null);
    render(view("vault"));
    await click("Propose them yourself");
    await user().click(await screen.findByRole("radio", { name: /^Nothing/ }));
    await click("Continue");
    await click("Read every rule");
    await screen.findByRole("dialog", { name: "Every rule" });
    named();
    expect(loose()).toEqual([]);
  });
});

describe("getting started giving way", () => {
  const serve = () => {
    on("GET", /\/asset-vault$/, () => json(group()));
    on("GET", new RegExp(`/v1/groups/${GROUP}$`), detail(GROUP, ada, bo));
  };
  afterEach(() => { vi.useRealTimers(); location.hash = ""; });

  it("goes once money is in the group, without the address changing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    serve();
    terms(null);
    on("GET", /\/balances$/, () => balances());
    render(view("vault"));
    expect(await screen.findByText(/choosing the first rules|Choose the rules/)).toBeTruthy();
    terms(active);
    on("GET", /\/balances$/, () => balances({ totalShares: "100" }));
    await vi.advanceTimersByTimeAsync(16_000);
    expect(await screen.findByRole("button", { name: "Take out" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "The group is open" })).toBeNull();
  });

  it("opens Take out from its address, also before the group is open", async () => {
    serve();
    terms(null);
    on("GET", /\/balances$/, () => balances());
    render(view("vault"));
    await screen.findByText(/choosing the first rules|Choose the rules/);
    location.hash = `#/g/${GROUP}/vault?leave`;
    expect(await screen.findByRole("dialog", { name: "Take out" })).toBeTruthy();
  });
});
