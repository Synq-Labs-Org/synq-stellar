// @vitest-environment jsdom
/** LOCAL_UNIT. Decisions, Strategies and Stop for a group that holds coins: stopping, proposing, signing, changing and starting new rules. */
import { cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { type ProposeAssetTermsRequest } from "@sync-stellar/schemas";
import { rememberGroupContracts } from "../src/lib/asset-groups-known.ts";
import { NODE_URL } from "../src/lib/chain-read.ts";
import { setAgentPublicKey } from "../src/lib/pins.ts";
import { GroupView } from "../src/views/Group.tsx";
import { Keypair, xdr } from "../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js";
import { REVIEWED_POOL_CODE } from "../src/views/group/start/pools.ts";
import {
  address, assetNodeEntries, bytes, HOLDER, i128, instanceEntryXdr, MANDATE, MEMBER, NOW, OTHER_CONTRACT, PINS, POOL, SECONDS, treeOf, u32, VAULT,
} from "./asset-groups-fixtures.ts";
import { createHash } from "node:crypto";
import vectors from "../../../packages/mandate/vectors/asset-params.json" with { type: "json" };
import { ASSET_AGENT_KIND, ASSET_LEASE_KIND } from "../../../packages/asset-agent/src/agent.ts";
import { AGENT_KIND } from "../../../packages/ledger/src/outbox.ts";
import type { ChatEvent } from "@sync-stellar/schemas";
import { decodeParams, fromHex, type AssetParams } from "../src/lib/asset-groups-params.ts";
import { AGENT_END, changes, SOMETHING_ELSE } from "../src/views/group/decisions-tab/plain.ts";
import { ProposalCard } from "../src/views/group/decisions-tab/ProposalCard.tsx";
import { useRulesActions } from "../src/views/asset-groups/useRulesActions.ts";
import { LastMoves } from "../src/views/group/strategies-tab/LastMoves.tsx";
import { firstParams, limit, map, price, vec, writtenHash } from "./asset-groups-terms-fixtures.ts";
import { GROUP, HASH as HASH_OF_MANDATE, json, mandate, refusal } from "./helpers.ts";
import { Mandates } from "../src/views/Mandates.tsx";
import {
  ME, BO, RULES, HASH, at, names, group, limits, priceShown, version, active, operation, SOURCES, asked, on, posted, passkey, transaction, sent, user, page, click, approveButton, enabled, proposalOperation, exitTree, emptyVec, exitConsent, useScreens,
} from "./asset-groups-screens-kit.tsx";
import { setReviewedPools } from "../src/lib/asset-groups-terms.ts";
import { TOKENS } from "../src/lib/pins.ts";

/** Holds back the screen's reading of the written terms. The check's own reading, inside the module, is not touched. */
const reading = vi.hoisted(() => ({ gate: null as Promise<void> | null, asked: 0 }));
vi.mock("../src/lib/asset-groups-terms.ts", async (original) => {
  const real = await original<typeof import("../src/lib/asset-groups-terms.ts")>();
  return {
    ...real,
    readWritten: async (text: string | null, termsHash: string) => {
      if (reading.gate) { reading.asked++; await reading.gate; }
      return real.readWritten(text, termsHash);
    },
  };
});

// The server's digest, which the fixtures use, opens the database migrations on import: a browser-like run cannot.
vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
// In a browser-like run bytes come from two realms, and the Stellar SDK accepts only one: use Node's for both.
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

useScreens();

// The pool these tests lend to stands on the list in place of the real one.
beforeEach(() => setReviewedPools([{ pool: POOL, codeHash: REVIEWED_POOL_CODE, coins: [TOKENS.USDC, TOKENS.XLM] }]));
afterEach(() => setReviewedPools(null));

describe("what has been stopped already", () => {
  const terms = (over: Record<string, unknown>) =>
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: { ...active, hash: RULES, ...over }, proposal: null }));

  it("does not offer to pause a paused group or to revoke a revoked agent again", async () => {
    terms({ paused: true });
    page("rules");
    await screen.findByText("The group is paused.");
    await click("Stop");
    expect(screen.queryByRole("button", { name: /^Pause the group/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Stop the agent/ })).toBeTruthy();
    cleanup();
    terms({ agentRevoked: true });
    page("rules");
    await screen.findByText("The agent is stopped.");
    await click("Stop");
    expect(screen.queryByRole("button", { name: /^Stop the agent/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Pause the group/ })).toBeTruthy();
    cleanup();
    terms({ paused: true, agentRevoked: true });
    page("rules");
    await screen.findByText("The agent is stopped.");
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("leaves out in an ordinary group too what is done already", async () => {
    const state = { now: "PAUSED" as const };
    on("GET", /\/mandates$/, () => json({ mandates: [mandate(NOW + 86_400_000, state.now)] }));
    const view = (revoked: string[]) => <Mandates groupId={GROUP} names={names} revision="" revoked={revoked} />;
    render(view([]));
    await screen.findByText("The group is paused.");
    expect(screen.queryByRole("button", { name: /^Pause the group/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Revoke the agent" })).toBeTruthy();
    cleanup();
    render(view([HASH_OF_MANDATE]));
    await screen.findByText("The agent is revoked.");
    expect(screen.queryByRole("button", { name: "Revoke the agent" })).toBeNull();
  });

  it("shows a tab left open the right kind of group at its next change of section", async () => {
    const answer = { status: "NOT_STARTED" };
    on("GET", /\/asset-vault$/, () => json(answer.status === "READY" ? group()
      : group({ status: "NOT_STARTED", mode: null, baseAsset: null, interfaceVersion: null, registryVersion: null, assets: [], founders: [], contracts: [] })));
    on("GET", /\/v1\/groups\/[^/]+$/, () => json({ group: { id: GROUP, chainGroupId: HASH, name: "Lisbon", createdBy: ME }, members: [] }));
    const view = (tab: "vault" | "funding") => <GroupView groupId={GROUP} tab={tab} me={ME} onAccessLost={() => {}} open={() => () => {}} />;
    const drawn = render(view("funding"));
    await waitFor(() => expect(asked.some((a) => /asset-vault$/.test(a.path))).toBe(true));
    answer.status = "READY";
    drawn.rerender(view("vault"));
    await screen.findByText(/Estimated value of everything/, {}, { timeout: 3000 });
  });
});

describe("who the rules list", () => {
  const proposed = () => posted(/terms$/)[0]!.body as ProposeAssetTermsRequest;
  const noRules = () => on("GET", /\/terms$/, () => json({ vault: SOURCES, active: null, proposal: null }));

  it("lists exactly the founders in the first rules, not someone who joined afterwards", async () => {
    noRules();
    page("rules", { founders: [MEMBER] });
    await click("Propose the first rules");
    await waitFor(() => expect(posted(/terms$/)).toHaveLength(1));
    expect(proposed().memberIds).toEqual([ME]);
  });

  it("proposes no first rules once a founder has left, and says why", async () => {
    noRules();
    page("rules", { founders: [MEMBER, OTHER_CONTRACT] });
    await screen.findByText(/One founder is no longer in this group/);
    expect(screen.getByRole("button", { name: "Propose the first rules" }).hasAttribute("disabled")).toBe(true);
  });

  it("puts a server refusal about founders in words", async () => {
    noRules();
    on("POST", /terms$/, () => json({ error: { code: "REQUEST_INVALID", field: "FirstRulesFounders", requestId: "r1" } }, 400));
    page("rules", { founders: [MEMBER, HOLDER] });
    await click("Propose the first rules");
    await screen.findByText(/The first rules must list exactly the founders/);
    expect(document.body.textContent).not.toContain("BadParams");
  });
});

describe("rules and safety", () => {
  it("pauses with a passkey and no money", async () => {
    on("POST", /\/pause$/, () => json(operation("PAUSE", treeOf("pause"))));
    page("rules");
    await click("Stop");
    await click(/^Pause the group/);
    await enabled();
    await click("Approve with passkey");
    await waitFor(() => expect(passkey).toHaveBeenCalledTimes(1));
  });

});

describe("new rules", () => {
  it("proposes the first rules for the members shown, with an agent that may do nothing, and signs the ones it checked", async () => {
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: null, proposal: null }));
    on("POST", /\/terms$/, () => json(proposalOperation(firstParams())));
    page("rules");
    await click("Propose the first rules");
    await enabled();
    expect(posted(/terms$/)[0]!.body).toEqual({ memberIds: [ME, BO], limits: {}, pools: [], periodSeconds: 86_400, approvalDays: 14, expiresDays: 365 });
    await click("Approve with passkey");
    await waitFor(() => expect(passkey).toHaveBeenCalledTimes(1));
  });

  it("refuses rules that add a member nobody listed", async () => {
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: null, proposal: null }));
    on("POST", /\/terms$/, () => json(proposalOperation(firstParams({ members: [MEMBER, HOLDER, OTHER_CONTRACT] }))));
    page("rules");
    await click("Propose the first rules");
    expect(await screen.findByText("Signing is blocked.")).toBeTruthy();
    expect(document.querySelector("[role=dialog] .notice-error")!.textContent).toMatch(/members in the rules/);
    expect(passkey).not.toHaveBeenCalled();
  });

  /** The proposal as listed, with the call that approves its hash. */
  function approving(listed: ReturnType<typeof version>, signs = listed.hash) {
    const unsigned = { ...listed, members: listed.members.map((m) => ({ ...m, approved: false })) };
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active, proposal: unsigned }));
    const tree = treeOf("approve");
    on("POST", /\/approval$/, () => json(operation("MANDATE_APPROVAL", { ...tree, args: [tree.args[0]!, bytes(signs)] })));
  }

  it("shows the words read from the signed bytes and then asks the passkey for that hash", async () => {
    approving(version(2, { summary: "Server words that lie: the agent may do nothing at all" }));
    page("rules");
    await click("Sign these rules");
    await enabled();
    expect(document.body.textContent).toContain("Adding one coin at a price");
    expect(document.body.textContent).toContain("Ada, Bo");
    expect(document.body.textContent).not.toContain("Server words that lie");
    await click("Approve with passkey");
    await waitFor(() => expect(passkey).toHaveBeenCalledTimes(1));
  });

  it("shows the written terms in full before they are signed", async () => {
    const words = "This is for Ana's course.\nWe don't touch it before June.";
    approving(version(2, { termsText: words }, { fields: { terms_hash: bytes(writtenHash(words)) } }));
    page("rules");
    await click("Sign these rules");
    await enabled();
    expect(document.body.textContent).toContain(words);
    expect(document.body.textContent).toContain("Sync's contract does not check these words");
  });

  const HELD = "Held back: nothing leaves before June.";
  it.each([
    ["signing listed rules", "Sign these rules", HELD, () => approving(version(2, { termsText: HELD }, { fields: { terms_hash: bytes(writtenHash(HELD)) } }))],
    ["proposing new ones", "Propose the first rules", "None.", () => {
      on("GET", /\/terms$/, () => json({ vault: SOURCES, active: null, proposal: null }));
      on("POST", /\/terms$/, () => json(proposalOperation(firstParams())));
    }],
  ])("keeps the passkey back while the written terms are not on the page, when %s", async (_name, open, shown, serve) => {
    let release = () => {};
    reading.gate = new Promise<void>((done) => { release = done; });
    reading.asked = 0;
    try {
      serve();
      page("rules");
      await click(open);
      await waitFor(() => expect(reading.asked).toBeGreaterThan(0));
      const approve = await approveButton();
      await new Promise((done) => setTimeout(done, 50));
      const sheet = () => document.querySelector("[role=dialog]")!.textContent!;
      expect(approve.hasAttribute("disabled")).toBe(true);
      expect(sheet()).not.toContain("Written terms");
      release();
      await enabled();
      expect(sheet()).toContain("Written terms");
      expect(sheet()).toContain(shown);
    } finally {
      reading.gate = null;
      release();
    }
  });

  it.each([
    ["the bytes allow the agent more than is listed", version(2, {}, { fields: { assets: vec([limit(5n), limit()]) } }), /agent may do/],
    ["the bytes turn on adding at a price", version(2, {}, { fields: { price: vec([price({ priced_deposit: xdr.ScVal.scvBool(true) })]) } }), /at a price/],
    ["the bytes pay expenses to someone", version(2, {}, { fields: { expense_payee: vec([address(HOLDER)]) } }), /expenses/],
    ["the bytes add a member", version(2, {}, { members: [MEMBER, HOLDER, VAULT] }), /members|cannot be read/],
    ["the bytes do not hash to what is signed", { ...version(2), paramsXdr: version(3).paramsXdr }, /reference/],
    ["the bytes are not terms", { ...version(2), paramsXdr: "0000000300000001", hash: createHash("sha256").update(Buffer.from("0000000300000001", "hex")).digest("hex") }, /cannot be read/],
    ["the written terms are not the ones referred to", version(2, { termsText: "Other words" }), /written terms/],
    ["written terms are referred to but not sent", version(2, {}, { fields: { terms_hash: bytes(writtenHash("Mei gets everything")) } }), /did not send/],
    ["other written terms are sent than the ones referred to", version(2, { termsText: "No further written terms." }, { fields: { terms_hash: bytes(writtenHash("Mei gets everything")) } }), /written terms/],
    ["the time to sign is not the one listed", version(2, { approvalDeadline: at(2 * 86_400) }), /time to sign/],
  ])("signs nothing when %s", async (_name, listed, words) => {
    approving(listed);
    page("rules");
    await click("Sign these rules");
    expect(await screen.findByText("Signing is blocked.")).toBeTruthy();
    expect(document.querySelector("[role=dialog] .notice-error")!.textContent).toMatch(words);
    expect(passkey).not.toHaveBeenCalled();
  });

  it("signs nothing when the call approves another hash than the rules shown", async () => {
    approving(version(2), HASH);
    page("rules");
    await click("Sign these rules");
    expect(await screen.findByText("Signing is blocked.")).toBeTruthy();
    expect(passkey).not.toHaveBeenCalled();
  });

  it("says what waits for every signature while a proposal is open", async () => {
    approving(version(2));
    page("rules");
    expect((await screen.findAllByText(/the rules in force stay as they are/)).length).toBeGreaterThan(0);
    expect(screen.getByText(/can hold the rules back for 7 days/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Change the rules" })).toBeNull();
  });
});

describe("changing the rules", () => {
  const POOL_LINE = "Contract address of pool 1";
  const fill = async (label: string, text: string) => {
    const input = screen.getByLabelText(label);
    await user().clear(input);
    await user().type(input, text);
  };

  it("proposes agent limits, a pool with its share per coin and price terms, and signs exactly those", async () => {
    on("POST", new RegExp(`^${NODE_URL.replaceAll(".", "\\.")}`), () => {
      const node = assetNodeEntries();
      node.result.entries.push({ xdr: instanceEntryXdr(POOL, REVIEWED_POOL_CODE, []) });
      return json(node);
    });
    on("POST", /\/terms$/, () => json(proposalOperation(firstParams({
      version: 2n,
      fields: {
        assets: vec([limit(50_0000000n), limit()]),
        pools: vec([map({ pool: address(POOL), wasm_hash: bytes(REVIEWED_POOL_CODE), asset: u32(0), max_exposure_bps: u32(2500) })]),
        price: vec([price({ priced_deposit: xdr.ScVal.scvBool(true) })]),
      },
    }))));
    page("rules", { pricedDepositDeployed: true });
    await click("Change the rules");
    await fill("Most in one action, USDC", "50");
    await click("Add a lending pool");
    await fill(POOL_LINE, POOL);
    await fill("Most lent to pool 1, % of the group's coin", "25");
    await user().click(screen.getByLabelText("Let members add one coin alone, at a price"));
    await click(/changes?$/);
    await enabled();
    const body = posted(/terms$/)[0]!.body as ProposeAssetTermsRequest;
    expect(body.limits.USDC!.maxActionAtoms).toBe("500000000");
    expect(body.pools).toEqual([{ pool: POOL, asset: "USDC", maxExposureBps: 2500 }]);
    expect(body.price).toEqual({ ...priceShown, pricedDeposit: true });
    expect(document.body.textContent).toContain("If a price is wrong");
    expect(document.body.textContent).toContain("at most 25% of the group's USDC");
    await click("Approve with passkey");
    await waitFor(() => expect(passkey).toHaveBeenCalledTimes(1));
  });

  it("proposes nothing while a figure or an address is wrong", async () => {
    page("rules");
    await click("Change the rules");
    await fill("Most in one action, USDC", "1.00000001");
    await click("Add a lending pool");
    await fill(POOL_LINE, POOL.slice(0, -1) + (POOL.endsWith("A") ? "B" : "A"));
    await fill("Spending limits start again every this many days", "0.5");
    await click(/changes?$/);
    const notice = document.querySelector(".notice-error")!.textContent!;
    expect(notice).toMatch(/most in one action/);
    expect(notice).toMatch(/pool's contract address/);
    expect(notice).toMatch(/above 0%/);
    expect(notice).toMatch(/whole number of days/);
    expect(posted(/terms$/)).toHaveLength(0);
  });

  it("does not offer a price where the group was set up without it", async () => {
    page("rules");
    await click("Change the rules");
    expect(screen.queryByLabelText("Let members add one coin alone, at a price")).toBeNull();
    expect(screen.getByText(/set up without it/)).toBeTruthy();
  });
});

describe("where prices come from, on the rules page", () => {
  it("says clearly when zero-share members can be removed without signing", async () => {
    page("rules");
    await click("Read every rule");
    expect(screen.getByText(/A member with no shares can be removed without signing/)).toBeTruthy();
    expect(document.body.textContent).not.toContain("nobody can be pushed out");
  });

  it("blocks activating rules when the node is down, agent key is missing, or agent differs, with Try again on node failure", async () => {
    const listed = version(2);
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active, proposal: listed }));
    on("POST", /\/activate$/, () => json({ executionId: sent.executionId, transaction: transaction() }));
    on("POST", new RegExp(NODE_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), () => Promise.reject(new TypeError("down")));
    page("rules");
    await click("Start the new rules");
    expect(await screen.findByText(/network could not be asked/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(posted(/activate$/)).toHaveLength(0);

    cleanup();
    setAgentPublicKey(null);
    page("rules");
    expect(await screen.findByText(/agent rules cannot be approved in this build/i)).toBeTruthy();
    await click("Start the new rules");
    expect(posted(/activate$/)).toHaveLength(0);

    cleanup();
    setAgentPublicKey(Keypair.fromRawEd25519Seed(Buffer.alloc(32, 11)).publicKey());
    page("rules");
    await click("Start the new rules");
    expect(await screen.findByText(/another agent/)).toBeTruthy();
    expect(posted(/activate$/)).toHaveLength(0);
  });

  describe("after the last signature", () => {
    const signed = (hash = version(2).hash) => ({ ...version(2), hash });
    const without = (...missing: string[]) => ({ ...version(2), members: version(2).members.map((m) => ({ ...m, approved: !missing.includes(m.address) })) });
    const holders = (...addresses: string[]) => on("GET", /\/holders$/, () => json({ holders: addresses.map((a) => ({ address: a, userId: null, sharesAtoms: "5", member: true, approved: true, payableAt: null })) }));
    const showing = (first: unknown) => {
      const shown = { proposal: first };
      on("GET", /\/terms$/, () => json({ vault: SOURCES, active, proposal: shown.proposal }));
      on("POST", new RegExp(NODE_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), () => Promise.reject(new TypeError("down")));
      return shown;
    };
    const openAndClose = async () => { await click("Sign these rules"); await click("Close"); };

    it("starts the rules by itself, with every check of the button, and leaves the button when that fails", async () => {
      holders(MEMBER);
      const shown = showing(without(MEMBER));
      page("rules");
      await screen.findByRole("button", { name: "Sign these rules" });
      shown.proposal = signed();
      await openAndClose();
      expect(await screen.findByText(/network could not be asked/)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Start the new rules" })).toBeTruthy();
      expect(posted(/activate$/)).toHaveLength(0);
    });

    it.each([
      ["somebody has not signed", () => without(HOLDER), [MEMBER]],
      ["a holder is left out", () => signed(), [MEMBER, OTHER_CONTRACT]],
      ["other rules took their place", () => signed("ab".repeat(32)), [MEMBER]],
    ] as const)("starts nothing when %s", async (_name, next, held) => {
      holders(...held);
      const shown = showing(without(MEMBER));
      page("rules");
      await screen.findByRole("button", { name: "Sign these rules" });
      shown.proposal = next();
      await openAndClose();
      await new Promise((r) => setTimeout(r, 200));
      expect(screen.queryByText(/could not be asked|not match|could not be checked/)).toBeNull();
      expect(posted(/activate$/)).toHaveLength(0);
    });

    it("starts nothing for somebody who only looks", async () => {
      holders(MEMBER);
      showing(signed());
      page("rules");
      await screen.findByRole("button", { name: "Start the new rules" });
      await new Promise((r) => setTimeout(r, 200));
      expect(screen.queryByText(/could not be asked|not match|could not be checked/)).toBeNull();
      expect(posted(/activate$/)).toHaveLength(0);
    });
  });

  it("keeps pause, revoke, leave, and remembered vault checks working with the node unreachable and no agent key", async () => {
    setAgentPublicKey(null);
    on("POST", new RegExp(NODE_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), () => Promise.reject(new TypeError("down")));
    on("POST", /\/pause$/, () => json(operation("PAUSE", treeOf("pause"))));
    page("rules");
    await click("Stop");
    await click(/^Pause the group/);
    await enabled();
    cleanup();

    on("POST", /\/revoke-agent$/, () => json(operation("AGENT_REVOKE", treeOf("revoke_agent"))));
    page("rules");
    await click("Stop");
    await click(/^Stop the agent/);
    await enabled();
    cleanup();

    rememberGroupContracts(GROUP, { vault: VAULT, mandate: MANDATE, authority: OTHER_CONTRACT });
    const none = await emptyVec();
    const swappedTree = { ...exitTree(), contract: OTHER_CONTRACT };
    swappedTree.args[4] = none;
    on("POST", /\/exits$/, () => json(operation("REDEEM_IN_KIND", swappedTree, exitConsent)));
    page("money", { contracts: [
      { role: "vault", address: OTHER_CONTRACT, wasmHash: PINS.vaultCode, transaction: null },
      { role: "mandate", address: MANDATE, wasmHash: PINS.mandateCode, transaction: null },
      { role: "authority", address: POOL, wasmHash: PINS.authorityCode, transaction: null },
    ] });
    await click("Take out");
    await user().click(await screen.findByRole("radio", { name: "All" }));
    await screen.findByText("You get about");
    await click("Review");
    expect(await screen.findByText(/differs from the one you used before/)).toBeTruthy();
  });

  it("shows the vault's sources and switch from the answer, and says when they are not the expected ones", async () => {
    const source = { reflector: `C${"R".repeat(55)}`, chainlink: `C${"K".repeat(55)}`, feedXlm: "1".repeat(64), feedUsdc: "2".repeat(64) };
    on("GET", /\/terms$/, () => json({ vault: { pricedDepositSwitch: true, priceSources: [source], matchesRegistry: false }, active: null, proposal: null }));
    page("rules");
    // Said on the page itself, before anything is opened.
    expect(await screen.findByText(/not the expected ones/)).toBeTruthy();
    await click("Where prices come from");
    expect(screen.getByText("Switched on for this group")).toBeTruthy();
    expect(screen.getByText(source.reflector)).toBeTruthy();
    expect(screen.getByText(source.feedUsdc)).toBeTruthy();
  });
});

const down = () => Promise.reject(new TypeError("Failed to fetch"));
const unread = () => refusal("READ_UNAVAILABLE", 503);
const pausing = () => on("POST", /\/pause$/, () => json(operation("PAUSE", treeOf("pause"))));
const text = () => document.body.textContent!;
/** Rules in force whose bytes say what is given. */
const inForce = (bytesOver: Parameters<typeof version>[2] = {}, over: Record<string, unknown> = {}) =>
  ({ ...version(1, over, bytesOver), paused: false, agentRevoked: false, epoch: 1, activeSince: at(-86_400) });
/** A limit with what the agent may do in it. */
const allows = (most: bigint, keep = 0) => map({
  max_action: i128(most), max_period_spend: i128(most * 2n), agent_budget: i128(most * 20n), min_liquid_bps: u32(keep), expense_max_op: i128(0n), expense_max_period: i128(0n),
});
const lending = (keep: number) => ({ fields: {
  assets: vec([allows(50_0000000n, keep), limit()]),
  pools: vec([map({ pool: address(POOL), wasm_hash: bytes("55".repeat(32)), asset: u32(0), max_exposure_bps: u32(5000) })]),
} });
const viewOf = (tab: "mandate" | "strategies") => {
  on("GET", /\/asset-vault$/, () => json(group()));
  on("GET", new RegExp(`/v1/groups/${GROUP}$`), () => json({
    group: { id: GROUP, chainGroupId: HASH, name: "Lisbon", createdBy: ME },
    members: [{ userId: ME, displayName: "Ada", smartAccount: MEMBER, role: "CREATOR" }, { userId: BO, displayName: "Bo", smartAccount: HOLDER, role: "MEMBER" }],
  }));
  return render(<GroupView groupId={GROUP} tab={tab} me={ME} onAccessLost={() => {}} open={() => () => {}} />);
};

describe("stopping when everything optional is down", () => {
  it("still pauses when no reading of rules, balances, holders or withdrawals answers", async () => {
    for (const path of [/\/balances$/, /\/holders$/, /\/terms$/, /\/withdrawals$/]) on("GET", path, unread);
    pausing();
    page("rules");
    await screen.findAllByText("Not known");
    expect(text()).not.toContain("Nothing needs you");
    await click("Stop");
    await click(/^Pause the group/);
    await enabled();
    await click("Approve with passkey");
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(1));
  });

  it("says the rules are being read until the answer comes, and only then that they are not known", async () => {
    let answer = () => {};
    const waiting = new Promise<void>((resolve) => { answer = resolve; });
    on("GET", /\/terms$/, (async () => { await waiting; return unread(); }) as never);
    page("rules");
    await screen.findByText("Reading the rules…");
    expect(screen.getAllByText("…")).toHaveLength(7);
    expect(screen.queryByText("Not known")).toBeNull();
    answer();
    expect(await screen.findAllByText("Not known", {}, { timeout: 3000 })).toHaveLength(7);
    expect(screen.queryByText("…")).toBeNull();
  });

  it("offers it to somebody the rules no longer list", async () => {
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: { ...active, members: [active.members[1]!] }, proposal: null }));
    page("rules");
    await screen.findByText("What we agreed");
    await click("Stop");
    expect(screen.getByRole("button", { name: /^Pause the group/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Stop the agent/ })).toBeTruthy();
  });

  it("sends nothing when the passkey is refused, and can be approved again", async () => {
    pausing();
    passkey.mockRejectedValueOnce(new DOMException("No.", "NotAllowedError"));
    page("rules");
    await click("Stop");
    await click(/^Pause the group/);
    await enabled();
    await click("Approve with passkey");
    await waitFor(() => expect(passkey).toHaveBeenCalledTimes(1));
    await enabled();
    expect(posted(/signature$/)).toHaveLength(0);
    expect(text()).not.toContain("Confirmed");
  });

  it("says nobody knows after a lost answer, and asks again only about the same signature", async () => {
    pausing();
    on("POST", /\/signature$/, down);
    page("rules");
    await click("Stop");
    await click(/^Pause the group/);
    await enabled();
    await click("Approve with passkey");
    await screen.findByText("We don't know yet");
    expect(screen.queryByText("Failed")).toBeNull();
    await user().click(within(screen.getByRole("dialog")).getByRole("button", { name: "Ask for the result of this same request" }));
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(2));
    expect(posted(/signature$/)[1]!.body).toEqual(posted(/signature$/)[0]!.body);
    expect(passkey).toHaveBeenCalledTimes(1);
    expect(posted(/pause$/)).toHaveLength(1);
  });

  it("stops from Strategies too, with the money unread and never shown as nothing", async () => {
    for (const path of [/\/balances$/, /\/terms$/, /\/holders$/]) on("GET", path, unread);
    on("POST", /\/revoke-agent$/, () => json(operation("AGENT_REVOKE", treeOf("revoke_agent"))));
    viewOf("strategies");
    expect((await screen.findAllByText("Not known", {}, { timeout: 3000 })).length).toBeGreaterThan(0);
    expect(document.querySelector(".strategy-orbs")!.textContent).not.toMatch(/\b0\b/);
    await click("Stop");
    await click(/^Stop the agent/);
    await enabled();
  });
});

describe("what the pages say of the rules", () => {
  const lies = "Server words that lie: the agent may move everything";

  it("takes what was agreed from the signed bytes, not from what the server says beside them", async () => {
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: inForce(lending(4000), { summary: lies, limits: { USDC: { ...limits, maxActionAtoms: "999" }, XLM: limits } }), proposal: null }));
    page("rules");
    await screen.findByText("Nothing needs you");
    await waitFor(() => expect(text()).toContain("at most 50% of the USDC"));
    const rows = document.querySelector(".decide-rows")!.textContent!;
    expect(rows).toContain("Moves at once, at most50");
    expect(rows).toContain("1,000 USDC in total while the rules last");
    expect(rows).toContain("Always keeps in cash40%");
    expect(rows).toContain("Pays expensesNever");
    expect(rows).toContain("only USDC");
    expect(text()).not.toContain(lies);
  });

  it("says the agent does nothing where the rules allow nothing", async () => {
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: inForce(), proposal: null }));
    page("rules");
    await waitFor(() => expect(document.querySelector(".decide-rows")!.textContent).toContain("Moves at once, at mostNothing"));
    expect(document.querySelector(".decide-rows")!.textContent).toContain("Lends to one poolNever");
  });

  it("names a change in a few words from both sets of signed bytes, with who has signed", async () => {
    const proposed = { ...version(2, { summary: lies, outsideHolders: [] }, lending(3000)), members: [{ address: MEMBER, userId: ME, approved: false }, { address: HOLDER, userId: BO, approved: true }] };
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: inForce(lending(4000)), proposal: proposed }));
    page("rules");
    await screen.findByText("Keep less in cash");
    expect(document.querySelector(".decide-what")!.textContent).toBe("Cash kept, USDC");
    expect(document.querySelector(".decide-what")!.classList.contains("sr-only")).toBe(false);
    expect(document.querySelector(".decide-change")!.textContent).toBe("from 40%to 30%");
    expect(text()).toContain("1 of 2 signed, waiting for you");
    expect(text()).toContain("Waiting for you");
    expect(screen.queryByRole("button", { name: "Start the new rules" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Change the rules" })).toBeNull();
    await click("Read every rule");
    expect(text()).toContain("What changes");
    expect(text()).not.toContain(lies);
  });

  it("offers no signature once the time to sign has ended", async () => {
    const late = { ...version(2, { approvalDeadline: at(-60) }, { fields: { approval_deadline: xdr.ScVal.scvU64(BigInt(SECONDS - 60)) } }),
      members: [{ address: MEMBER, userId: ME, approved: false }, { address: HOLDER, userId: BO, approved: false }] };
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active, proposal: late }));
    page("rules");
    await screen.findByText("The time to sign has ended.");
    expect(screen.queryByRole("button", { name: "Sign these rules" })).toBeNull();
  });

  it("keeps the button to start rules everyone listed signed, though a holder is left out", async () => {
    on("GET", /\/holders$/, () => json({ holders: [{ address: OTHER_CONTRACT, userId: null, sharesAtoms: "5", member: true, approved: false, payableAt: null }] }));
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active, proposal: version(2) }));
    page("rules");
    expect(await screen.findByRole("button", { name: "Start the new rules" })).toBeTruthy();
    expect(text()).toContain("must sign too");
  });
});

describe("strategies", () => {
  const lent = () => on("GET", /\/terms$/, () => json({ vault: SOURCES, active: inForce(lending(4000)), proposal: null }));

  it("shows each coin as cash and lent, and where the lent money is", async () => {
    lent();
    viewOf("strategies");
    const orb = await screen.findByRole("button", { name: /^40\s*lent/ }, { timeout: 3000 });
    expect(screen.getByRole("button", { name: /^60\s*cash\s*USDC/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^400\s*cash\s*XLM/ })).toBeTruthy();
    await user().click(orb);
    expect(text()).toContain(POOL);
    expect(text()).toContain("40% of USDC");
    await screen.findByText("May lend up to 50% of USDC");
    expect(text()).toContain("50 USDC at once · 100 a day · keeps 40% cash");
    expect(screen.queryByText("Last moves")).toBeNull();
  });

  it("holds only XLM without a word of USDC", async () => {
    on("GET", /\/asset-vault$/, () => json(group({ mode: "XLM_ONLY" })));
    on("GET", new RegExp(`/v1/groups/${GROUP}$`), () => json({ group: { id: GROUP, chainGroupId: HASH, name: "Lisbon", createdBy: ME }, members: [] }));
    render(<GroupView groupId={GROUP} tab="strategies" me={ME} onAccessLost={() => {}} open={() => () => {}} />);
    await screen.findByRole("button", { name: /^400\s*cash\s*XLM/ }, { timeout: 3000 });
    expect(document.querySelector(".strategy-orbs")!.textContent).not.toContain("USDC");
  });

  it("says it moves nothing once stopped, and still offers the pause", async () => {
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: { ...inForce(lending(4000)), agentRevoked: true }, proposal: null }));
    viewOf("strategies");
    await screen.findByText("It moves nothing now.", {}, { timeout: 3000 });
    await click("Stop");
    expect(screen.queryByRole("button", { name: /^Stop the agent/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Pause the group/ })).toBeTruthy();
  });
});

/* ---- what a proposal is said to change ---- */

const vector = (name: string): AssetParams => decodeParams(fromHex(vectors.valid.find((v) => v.name === name)!.xdrHex));
/** Both coins, two different pools, a price and a payee, and the agent ending with the rules, with ordinary times. */
const full = (): AssetParams => { const p = vector("mixed-priced-on-recommended-caps"); return { ...p, agentExpiresAt: p.expiresAt, pools: p.pools.filter((r, i) => p.pools.findIndex((o) => o.pool === r.pool) === i) }; };
const said = (a: AssetParams, b: AssetParams) => changes(a, b, (who) => who);

/**
 * Every value the rules hold, and how a change to it is said. A field added to the rules is read by the decoder, is
 * not in this list, and fails the test until somebody decides what to say of it.
 */
const HOW: Record<string, "time" | "named" | "fixed"> = {
  schema: "fixed", version: "time", groupId: "fixed", networkId: "fixed", vault: "fixed", authority: "fixed", mode: "fixed", usdc: "fixed", xlm: "fixed",
  "members.0": "named", periodSecs: "named", agent: "named", agentExpiresAt: "named", approvalDeadline: "time", expiresAt: "named", termsHash: "named",
  "expensePayee.0": "named",
  ...Object.fromEntries([0, 1].flatMap((i) => ["maxAction", "maxPeriodSpend", "agentBudget", "minLiquidBps", "expenseMaxOp", "expenseMaxPeriod"].map((k) => [`assets.${i}.${k}`, "named" as const]))),
  ...Object.fromEntries(["pool", "asset", "wasmHash", "maxExposureBps"].map((k) => [`pools.0.${k}`, "named" as const])),
  ...Object.fromEntries(["reflectorMaxAge", "xlmMaxAge", "usdcMaxAge", "maxDivergenceBps", "haircutBps", "minRate", "maxRate", "pricedDeposit", "lifeBps", "xlmMinBps", "xlmMaxBps",
    "op.bps", "op.amount", "member.bps", "member.amount", "period.bps", "period.amount"].map((k) => [`price.0.${k}`, "named" as const])),
};
/** The first entry of a list stands for the rest; both coins' limits are walked. */
const leaves = (value: unknown, path: string[] = []): string[] => {
  if (value === null || typeof value !== "object") return [path.join(".")];
  const entries = Array.isArray(value) && path.at(-1) !== "assets" ? Object.entries(value).slice(0, 1) : Object.entries(value);
  return entries.flatMap(([key, inner]) => leaves(inner, [...path, key]));
};
const other = (path: string, value: unknown): unknown => {
  if (path === "mode") return "USDC_ONLY";
  if (path === "pools.0.asset") return 1 - (value as number);
  if (typeof value === "bigint") return value + 1n;
  if (typeof value === "number") return value + 1;
  if (typeof value === "boolean") return !value;
  return `${String(value).slice(0, -1)}${String(value).endsWith("2") ? "3" : "2"}`;
};
const changed = (from: AssetParams, path: string): AssetParams => {
  const next = structuredClone(from);
  const keys = path.split(".");
  const holder = keys.slice(0, -1).reduce((o, k) => (o as Record<string, unknown>)[k], next as unknown) as Record<string, unknown>;
  holder[keys.at(-1)!] = other(path, holder[keys.at(-1)!]);
  return next;
};

describe("a change never goes unsaid", () => {
  it("has decided what to say of every value in the rules", () => {
    expect(leaves(full()).sort()).toEqual(Object.keys(HOW).sort());
  });

  it.each(Object.entries(HOW))("%s (%s)", (path, how) => {
    const found = said(full(), changed(full(), path));
    if (how === "time") return expect(found).toEqual([]);
    expect(found.length).toBeGreaterThan(0);
    expect(found.map((c) => c.label)).not.toContain(SOMETHING_ELSE.label);
    expect(found.some((c) => c.fixed)).toBe(how === "fixed");
    for (const c of found) expect(c.from === c.to && c.label !== "Written terms").toBe(false);
  });

  it("calls a renewal only what moves the version, the deadlines and the end, the agent's with it", () => {
    const next = { ...full(), version: full().version + 1, approvalDeadline: full().approvalDeadline + 60n, expiresAt: full().expiresAt + 60n };
    // The agent may move and pay under these rules, so the later end is said, and as more.
    for (const renewed of [{ ...next, agentExpiresAt: next.expiresAt }, next]) {
      expect(said(full(), renewed).map((c) => [c.label, c.risk, c.renewal])).toEqual([["Rules end", true, true]]);
    }
    const longer = { ...next, agentExpiresAt: next.expiresAt + 60n };
    expect(said(full(), longer).map((c) => c.label)).toEqual([AGENT_END, "Rules end"]);
    const early = { ...full(), agentExpiresAt: full().expiresAt - 60n };
    expect(said(early, { ...next, agentExpiresAt: next.expiresAt })[0]).toMatchObject({ label: AGENT_END, risk: true });
  });

  const extra = <T,>(value: T, key = "somethingNew"): T => ({ ...value, [key]: 1n });
  it.each<[string, (p: AssetParams) => AssetParams]>([
    ["a field nobody has written yet", (p) => extra(p)],
    ["a new limit", (p) => ({ ...p, assets: [extra(p.assets[0]), p.assets[1]] })],
    ["a new pool rule", (p) => ({ ...p, pools: p.pools.map((r, i) => (i ? r : extra(r))) })],
    ["a new price rule", (p) => ({ ...p, price: [extra(p.price[0]!)] })],
    ["a new part of a cap", (p) => ({ ...p, price: [{ ...p.price[0]!, op: extra(p.price[0]!.op) }] })],
    ["members in another order", (p) => ({ ...p, members: [...p.members].reverse() })],
    ["a member twice", (p) => ({ ...p, members: [...p.members, p.members[0]!] })],
    ["pools in another order", (p) => ({ ...p, pools: [...p.pools].reverse() })],
    ["a pool twice", (p) => ({ ...p, pools: [...p.pools, p.pools[0]!] })],
    ["a second payee", (p) => ({ ...p, expensePayee: [...p.expensePayee, p.members[0]!] })],
    ["a second price", (p) => ({ ...p, price: [...p.price, p.price[0]!] })],
    ["no price where there was one", (p) => ({ ...p, price: [] })],
  ])("says that something else changes for %s", (_name, make) => {
    expect(said(full(), make(full()))[0]).toEqual(SOMETHING_ELSE);
  });

  it("says it of a limit for a coin the group does not hold, and of a pool for one", () => {
    const one = vector("usdc-only-defaults");
    expect(said(one, changed(one, "assets.1.maxAction"))[0]).toEqual(SOMETHING_ELSE);
    const pool = { ...one.pools[0]!, asset: 1 as const };
    expect(said(one, { ...one, pools: [...one.pools, pool] }).map((c) => c.title)).toContain("Lend to a new pool");
  });

  it("names a price rule and both its values as the rules are written", () => {
    const price = { ...full().price[0]!, maxDivergenceBps: 100, haircutBps: 300 };
    const before = { ...full(), price: [{ ...price, maxDivergenceBps: 50, haircutBps: 200 }] };
    expect(said(before, { ...full(), price: [price] }).map((c) => [c.label, c.from, c.to])).toEqual([
      ["Margin taken around the price", "2%", "3%"], ["The two price sources may differ by at most", "0.5%", "1%"],
    ]);
  });
});

describe("the card of a proposal", () => {
  const card = (before: AssetParams, params: AssetParams) => render(
    <ProposalCard proposal={{ ...version(2), members: [{ address: MEMBER, userId: ME, approved: false }] }} before={before} first={false} params={params}
      unreadable={false} me={MEMBER} holders={null} nameOf={() => "Ada"} named={(a) => a.slice(0, 4)} now={NOW} canSign onSign={() => {}} onStart={() => {}}
      starting={false} block={null} startError={null} />,
  );
  const lines = () => document.querySelector(".decide-changes")!.textContent!;

  it("folds away nothing that lets more money move, adds a receiver or removes a person", () => {
    const before = full();
    const [usdc, xlm] = before.assets;
    const after: AssetParams = {
      ...before, members: before.members.slice(1), agent: before.members[0]!, expensePayee: [before.members[1]!],
      pools: [...before.pools, { ...before.pools[0]!, pool: before.vault }],
      assets: [{ ...usdc, maxAction: usdc.maxAction + 1n, maxPeriodSpend: usdc.maxPeriodSpend - 1n }, { ...xlm, agentBudget: xlm.agentBudget - 1n }],
      termsHash: "00".repeat(32),
    };
    card(before, after);
    for (const label of ["Removed", "Agent's account", "Expenses paid to", "Pool ", "At once, USDC"]) expect(lines()).toContain(label);
    expect(lines()).toContain("Written terms");
    expect(lines()).not.toContain("In total, XLM");
    expect(lines()).toContain("And 2 more. Read every rule.");
  });

  it("puts what cannot be named first", () => {
    card(full(), { ...full(), members: [...full().members].reverse(), termsHash: "00".repeat(32) });
    expect(document.querySelector(".decide-changes li")!.textContent).toBe(SOMETHING_ELSE.label);
    expect(screen.queryByText("Renew the rules")).toBeNull();
  });

  it("offers no signature over a change this app refuses, and says why", () => {
    card(full(), changed(full(), "vault"));
    expect(document.body.textContent).toContain("These rules change the vault, which a group's rules can never change. Do not sign them.");
    expect(screen.queryByRole("button", { name: "Sign these rules" })).toBeNull();
  });

  it("warns of another group's rules, which only the contract refuses", () => {
    card(full(), changed(full(), "groupId"));
    expect(document.body.textContent).toContain("These rules change the group they are for");
    expect(screen.getByRole("button", { name: "Sign these rules" })).toBeTruthy();
  });
});

describe("the agent's last moves", () => {
  /** As the database writes it (emit_tx_state): the action is the execution's kind. */
  const event = (seq: number, action: string) => ({
    seq: String(seq), kind: "TX_STATE", occurredAt: at(0),
    payload: { executionId: `0000000${seq}-0000-4000-8000-000000000000`, transaction: "55".repeat(32), txHash: "55".repeat(32), state: "CONFIRMED", finality: "CONFIRMED", ledger: 9, action, expired: false },
  }) as unknown as ChatEvent;

  it.each([["a coin group", ASSET_AGENT_KIND], ["a group of the earlier kind", AGENT_KIND]])("shows a move of %s", (_name, kind) => {
    render(<LastMoves events={[event(1, kind)]} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });

  it("leaves out the opening of the agent's permission, which moves nothing", () => {
    render(<LastMoves events={[event(1, ASSET_LEASE_KIND)]} />);
    expect(screen.queryByText("Last moves")).toBeNull();
  });
});

describe("a proposal that changes who is in, made on Members", () => {
  it.each<[string, string, string[], string[]]>([
    ["leaves somebody out", "Remove Bo", [MEMBER, HOLDER], [MEMBER]],
    ["adds somebody", "Add Bo", [MEMBER], [MEMBER, HOLDER]],
  ])("that %s is read and signed here", async (_name, title, now, next) => {
    const listed = (addresses: string[]) => addresses.map((address) => ({ address, userId: address === MEMBER ? ME : BO, approved: false }));
    const bytesOf = (addresses: string[]) => ({ fields: { members: vec(addresses.map(address)) } });
    const proposed = { ...version(2, {}, bytesOf(next)), members: listed(next) };
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: { ...version(1, {}, bytesOf(now)), members: listed(now), paused: false, agentRevoked: false, epoch: 1, activeSince: at(-100) }, proposal: proposed }));
    const tree = treeOf("approve");
    on("POST", /\/approval$/, () => json(operation("MANDATE_APPROVAL", { ...tree, args: [tree.args[0]!, bytes(proposed.hash)] })));
    page("rules");
    await screen.findByRole("heading", { name: title });
    await click("Sign these rules");
    await enabled();
    await click("Approve with passkey");
    await waitFor(() => expect(passkey).toHaveBeenCalledTimes(1));
  });

  it("offers nobody to remove, add or pay out here", async () => {
    on("GET", /\/holders$/, () => json({ holders: [{ address: HOLDER, userId: BO, sharesAtoms: "5", member: false, approved: false, payableAt: at(-1) }] }));
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: { ...active, members: [active.members[0]!], hash: RULES }, proposal: null }));
    page("rules");
    await screen.findByText("Nothing needs you");
    expect(screen.queryByRole("button", { name: /^(Remove|Add|Pay out)/ })).toBeNull();
  });
});

describe("left-out holders from outsideHolders", () => {
  const dec = (over: Parameters<typeof firstParams>[0] = {}): AssetParams =>
    decodeParams(new Uint8Array(Buffer.from(firstParams(over).toXdr())));

  it("never says 'Everyone signed' when holders is stale and proposal.outsideHolders lists an unsigned holder", () => {
    const listed = version(2, {
      members: [{ address: MEMBER, userId: ME, approved: true }],
      outsideHolders: [{ address: HOLDER, approved: false }],
    }, { members: [MEMBER] });
    render(<ProposalCard proposal={listed as never} before={null} first={false} params={dec({ members: [MEMBER] })} unreadable={false}
      me={MEMBER} holders={{ holders: [] }} nameOf={() => "Ada"} named={(a) => a} now={NOW}
      canSign={false} onSign={() => {}} onStart={() => {}} starting={false} block={null} startError={null} />);
    expect(screen.queryByText("Everyone signed")).toBeNull();
    expect(document.body.textContent).toContain("must sign too");
  });

  it("never says 'Everyone signed' when outsideHolders was not read", () => {
    const listed = version(2, {
      members: [{ address: MEMBER, userId: ME, approved: true }],
      outsideHolders: null,
    }, { members: [MEMBER] });
    render(<ProposalCard proposal={listed as never} before={null} first={false} params={dec({ members: [MEMBER] })} unreadable={false}
      me={MEMBER} holders={{ holders: [] }} nameOf={() => "Ada"} named={(a) => a} now={NOW}
      canSign={false} onSign={() => {}} onStart={() => {}} starting={false} block={null} startError={null} />);
    expect(screen.queryByText("Everyone signed")).toBeNull();
    expect(document.body.textContent).toMatch(/not known/i);
  });

  it("says 'Everyone signed' when outsideHolders was read and all listed and outside holders signed", () => {
    const listed = version(2, {
      members: [{ address: MEMBER, userId: ME, approved: true }],
      outsideHolders: [{ address: HOLDER, approved: true }],
    }, { members: [MEMBER] });
    render(<ProposalCard proposal={listed as never} before={null} first={false} params={dec({ members: [MEMBER] })} unreadable={false}
      me={MEMBER} holders={null} nameOf={() => "Ada"} named={(a) => a} now={NOW}
      canSign={false} onSign={() => {}} onStart={() => {}} starting={false} block={null} startError={null} />);
    expect(screen.getByText("Everyone signed")).toBeTruthy();
  });

  it("sets holderVote=true when holders is null or stale and proposal.outsideHolders lists me as unsigned", () => {
    const listed = version(2, {
      members: [{ address: MEMBER, userId: ME, approved: true }],
      outsideHolders: [{ address: HOLDER, approved: false }],
    }, { members: [MEMBER] });
    const { result } = renderHook(() => useRulesActions({
      where: { groupId: GROUP, group: group(), member: HOLDER },
      people: [{ userId: ME, displayName: "Ada", smartAccount: MEMBER }, { userId: BO, displayName: "Bo", smartAccount: HOLDER }],
      terms: { vault: null, active: null, proposal: listed as never },
      holders: null,
      names: (id) => id,
      now: NOW,
      onChanged: () => {},
    }));
    expect(result.current.holderVote).toBe(true);
  });

  it("sets holderVote=false when proposal.outsideHolders says I already signed even if holders still lists me", () => {
    const listed = version(2, {
      members: [{ address: MEMBER, userId: ME, approved: true }],
      outsideHolders: [{ address: HOLDER, approved: true }],
    }, { members: [MEMBER] });
    const { result } = renderHook(() => useRulesActions({
      where: { groupId: GROUP, group: group(), member: HOLDER },
      people: [{ userId: ME, displayName: "Ada", smartAccount: MEMBER }, { userId: BO, displayName: "Bo", smartAccount: HOLDER }],
      terms: { vault: null, active: null, proposal: listed as never },
      holders: { holders: [{ address: HOLDER, userId: BO, sharesAtoms: "10", member: true, approved: false, payableAt: null }] },
      names: (id) => id,
      now: NOW,
      onChanged: () => {},
    }));
    expect(result.current.holderVote).toBe(false);
  });
});
