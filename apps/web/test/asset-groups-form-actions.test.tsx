// @vitest-environment jsdom
/** LOCAL_UNIT. What a proposal is made of between the form and the passkey, and how written terms are drawn. */
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssetTermsView } from "@sync-stellar/schemas";
import * as assetGroupsApi from "../src/lib/asset-groups-api.ts";
import * as assetGroupsCheck from "../src/lib/asset-groups-check.ts";
import * as assetGroupsTerms from "../src/lib/asset-groups-terms.ts";
import { decodeParams, fromHex } from "../src/lib/asset-groups-params.ts";
import type { Edited } from "../src/lib/asset-groups-rules.ts";
import { setAgentPublicKey, TOKENS } from "../src/lib/pins.ts";
import { RulesWords } from "../src/views/asset-groups/RulesWords.tsx";
import { useRulesActions } from "../src/views/asset-groups/useRulesActions.ts";
import { HOLDER, MEMBER, NOW } from "./asset-groups-fixtures.ts";
import { AGENT, firstParams, writtenHash } from "./asset-groups-terms-fixtures.ts";
import { bytes } from "./asset-groups-fixtures.ts";
import { GROUP } from "./helpers.ts";

// In a browser-like run bytes come from two realms, and the Stellar SDK accepts only one: use Node's for both.
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});
// The server's digest, which the fixtures use, opens the database migrations on import: a browser-like run cannot.
vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
beforeEach(() => setAgentPublicKey(AGENT));
afterEach(() => { cleanup(); setAgentPublicKey(null); });

const hex = (params: ReturnType<typeof firstParams>) => Buffer.from(params.toXdr()).toString("hex");
const IN_FORCE = "Ask before September.";
const active = {
  paused: false, agentRevoked: false, epoch: 0, activeSince: new Date(NOW).toISOString(),
  hash: "ab".repeat(32), paramsXdr: hex(firstParams({ fields: { terms_hash: bytes(writtenHash(IN_FORCE)) } })), version: 1, mode: "MIXED",
  members: [{ address: MEMBER, userId: "u-ada", approved: true }, { address: HOLDER, userId: "u-bo", approved: true }],
  limits: {}, pools: [], expensePayee: null, periodSeconds: 86_400, price: null, termsText: IN_FORCE,
  expiresAt: new Date(NOW + 30 * 86_400_000).toISOString(), agentExpiresAt: new Date(NOW + 30 * 86_400_000).toISOString(),
} as unknown as NonNullable<AssetTermsView["active"]>;
const edited: Edited = { limits: {} as Edited["limits"], pools: [], payee: null, periodSeconds: 86_400, price: null };

/** The terms the phone will hold the bytes against, after the form's values are proposed. */
function proposed(go: (actions: ReturnType<typeof useRulesActions>) => void) {
  const { result } = renderHook(() => useRulesActions({
    where: { groupId: GROUP, group: { mode: "MIXED", founders: [MEMBER, HOLDER] } as never, member: MEMBER },
    people: [{ userId: "u-ada", displayName: "Ada", smartAccount: MEMBER }, { userId: "u-bo", displayName: "Bo", smartAccount: HOLDER }],
    terms: { vault: null, active, proposal: null }, holders: null, names: (id) => id, now: NOW, onChanged: () => {},
  }));
  act(() => go(result.current));
  const intent = result.current.approval!.intent;
  if (intent.kind !== "PROPOSE") throw new Error("not a proposal");
  return intent.terms;
}

describe("the written terms of a proposal", () => {
  it("are the ones typed", () => {
    expect(proposed((a) => a.proposeEdited({ ...edited, termsText: "Mei pays first." }))).toMatchObject({ termsText: "Mei pays first." });
    expect(proposed((a) => a.proposeEdited(edited))).not.toHaveProperty("termsText");
  });

  it("are held to the signed words where they are only carried on", () => {
    const carried = writtenHash(IN_FORCE);
    expect(proposed((a) => a.proposeEdited({ ...edited, termsText: IN_FORCE }))).toMatchObject({ termsText: IN_FORCE, wordsInForce: carried });
    const members = [{ userId: "u-ada", address: MEMBER }];
    expect(proposed((a) => a.propose("Leave Bo out", members, active, "Bo is left out."))).toMatchObject({ termsText: IN_FORCE, wordsInForce: carried });
    expect(proposed((a) => a.proposeEdited({ ...edited, termsText: "Mei pays first." }))).not.toHaveProperty("wordsInForce");
  });
});

describe("written terms as they are drawn", () => {
  it("are text and nothing more, with what the contract does not do", async () => {
    const words = '<a href="https://example.invalid">Sign here</a> <img src=x>';
    const params = decodeParams(fromHex(hex(firstParams({ fields: { terms_hash: bytes(writtenHash(words)) } }))));
    render(<RulesWords params={params} written={words} nameOf={(a) => a} now={NOW} />);
    expect(await screen.findByText(words)).toBeTruthy();
    expect(document.querySelector("a, img")).toBeNull();
    expect(document.body.textContent).toContain("Sync's contract does not check these words");
  });
});

describe("automatic activation after signing", () => {
  it("does not fire from an earlier signer's tab when someone else signs last, and does fire from the last signer's tab", async () => {
    const activate = vi.spyOn(assetGroupsApi, "assetApi").mockResolvedValue({
      executionId: "11111111-1111-4111-8111-111111111111",
      transaction: { finality: "PENDING", state: "SUBMITTED", txHash: "aa".repeat(32) },
    } as never);
    const verify = vi.spyOn(assetGroupsTerms, "verifyRulesAgent").mockResolvedValue({
      networkId: "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472",
      vault: "CC", authority: "CA", usdc: TOKENS.USDC, xlm: TOKENS.XLM, pools: [],
    } as never);
    const chain = vi.spyOn(assetGroupsCheck, "verifyAssetContractsOnChain").mockResolvedValue(undefined as never);
    const pools = vi.spyOn(assetGroupsTerms, "poolProblems").mockReturnValue([]);
    try {
      const makeProposal = (ada: boolean, bo: boolean) => ({
        ...active, hash: "cd".repeat(32), approvalDeadline: new Date(NOW + 86_400_000).toISOString(),
        members: [{ address: MEMBER, userId: "u-ada", approved: ada }, { address: HOLDER, userId: "u-bo", approved: bo }],
      }) as unknown as NonNullable<AssetTermsView["proposal"]>;
      const group = {
        groupId: GROUP, status: "READY", mode: "MIXED", founders: [MEMBER, HOLDER],
        assets: [{ asset: "USDC", contract: TOKENS.USDC }, { asset: "XLM", contract: TOKENS.XLM }],
        contracts: [
          { role: "vault", address: "CC", wasmHash: "11".repeat(32), transaction: null },
          { role: "mandate", address: "CM", wasmHash: "22".repeat(32), transaction: null },
          { role: "authority", address: "CA", wasmHash: "33".repeat(32), transaction: null },
        ],
      } as never;
      const people = [{ userId: "u-ada", displayName: "Ada", smartAccount: MEMBER }, { userId: "u-bo", displayName: "Bo", smartAccount: HOLDER }];

      // Case 1: Ada signs FIRST (Bo has not approved yet). When Bo later signs, Ada's tab must NOT activate.
      const first = renderHook(({ proposal }) => useRulesActions({
        where: { groupId: GROUP, group, member: MEMBER },
        people, terms: { vault: null, active: null, proposal }, holders: null, names: (id) => id, now: NOW, onChanged: () => {},
      }), { initialProps: { proposal: makeProposal(false, false) } });
      act(() => first.result.current.signProposal());
      first.rerender({ proposal: makeProposal(true, false) });
      first.rerender({ proposal: makeProposal(true, true) });
      await new Promise((r) => setTimeout(r, 30));
      expect(activate).not.toHaveBeenCalled();

      // Case 2: Ada signs LAST (Bo already approved). Ada's tab activates once.
      const last = renderHook(({ proposal }) => useRulesActions({
        where: { groupId: GROUP, group, member: MEMBER },
        people, terms: { vault: null, active: null, proposal }, holders: null, names: (id) => id, now: NOW, onChanged: () => {},
      }), { initialProps: { proposal: makeProposal(false, true) } });
      act(() => last.result.current.signProposal());
      last.rerender({ proposal: makeProposal(true, true) });
      await waitFor(() => expect(activate).toHaveBeenCalledTimes(1));
      expect(activate).toHaveBeenCalledWith("activateAssetTerms", expect.objectContaining({ params: { id: GROUP, hash: "cd".repeat(32) } }));

      // Case 3: both open the signing before either has signed, and Ada's signature is the later one. She still starts them.
      activate.mockClear();
      const together = renderHook(({ proposal }) => useRulesActions({
        where: { groupId: GROUP, group, member: MEMBER },
        people, terms: { vault: null, active: null, proposal }, holders: null, names: (id) => id, now: NOW, onChanged: () => {},
      }), { initialProps: { proposal: makeProposal(false, false) } });
      act(() => together.result.current.signProposal());
      together.rerender({ proposal: makeProposal(false, true) });
      together.rerender({ proposal: makeProposal(true, true) });
      await waitFor(() => expect(activate).toHaveBeenCalledTimes(1));
    } finally {
      activate.mockRestore(); verify.mockRestore(); chain.mockRestore(); pools.mockRestore();
    }
  });
});
