/**
 * A step towards or from another chain that meets archived data: the waking is offered for that very step, nothing is
 * asked of a wallet, and the step can be asked for again. The passkey and the byte checks are stand-ins; they have
 * tests of their own.
 */
// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssetGroupDto, AssetTermsView, Departure } from "@sync-stellar/schemas";
import { setRestoreNeededHandler } from "../src/lib/api.ts";
import { TESTNET_NETWORK_ID } from "../src/lib/network.ts";
import { GroupFromChain } from "../src/views/from-chain/GroupFromChain.tsx";
import { ToChain } from "../src/views/to-chain/ToChain.tsx";
import { contract, GROUP, HASH, json, prepared, refusal } from "./helpers.ts";

const signDeparture = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/departures.ts", async (original) => ({ ...await original<object>(), signDeparture }));
vi.mock("../src/lib/signing.ts", async (original) => ({ ...await original<object>(), signDigest: vi.fn(async () => ASSERTION) }));
vi.mock("../src/lib/groupChain.ts", async (original) => ({
  ...await original<object>(), checkIntent: vi.fn(async () => ({ digest: new Uint8Array(32), rpId: "localhost", credentialId: "c", receiver: RECEIVER, claimId: HASH, expiresAt: 1 })),
}));

const ASSERTION = { credentialId: "c", clientDataJSON: "a", authenticatorData: "a", signature: "a" };
const RECEIVER = contract("R");
const ACCOUNT = contract("A");
const PASSKEY = { credentialId: "c", rpId: "localhost", allowCredentials: [], authorization: { unsignedEntry: "AAAA", networkPassphrase: "x", contextRuleIds: [0] } };

afterEach(() => { cleanup(); setRestoreNeededHandler(() => {}); vi.unstubAllGlobals(); localStorage.clear(); });

/** Answers by the end of the path; keeps what was asked. */
function server(table: [RegExp, () => Response][]): string[] {
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = `${init?.method ?? "GET"} ${String(url).split("?")[0]}`;
    asked.push(path);
    const found = table.find(([pattern]) => pattern.test(path));
    return found ? found[1]() : refusal("RESOURCE_NOT_FOUND", 404);
  }));
  return asked;
}

const departure: Departure = {
  id: "ab".repeat(32), state: "BURN", domain: 6, chainId: 84532, chainName: "Base Sepolia", recipient: "0x7EbFd8d7893037bb192c2160bC3EAaCBADBBF9ac",
  amountAtoms: "50000000", feeAtoms: "600000", arrivesAtoms: "49400000", feeFinal: false, expectedSeconds: 20, createdAt: "2026-12-28T11:00:00.000Z",
  burnTxHash: null, mintTxHash: null, reason: null, manual: null,
};

describe("a step that meets archived data", () => {
  it("offers the waking for the second approval itself, and asks for that step again, not the first", async () => {
    const base = prepared(Date.now() + 60_000);
    const signing = {
      operationId: base.operationId, step: "BURN", invocation: base.invocation, networkId: TESTNET_NETWORK_ID, signingPayload: "AA", expiresAt: base.expiresAt, ...PASSKEY,
    };
    signDeparture.mockResolvedValue(ASSERTION);
    const asked = server([
      [/prepare$/, () => json(signing)],
      [/signature$/, () => refusal("RESTORE_NEEDED", 409)],
    ]);
    const woken = vi.fn();
    setRestoreNeededHandler(woken);
    render(<ToChain account={ACCOUNT} state={{ chains: [], departures: [departure], loading: false, failed: null, shown: true, reload: () => {} }}
      openId={departure.id} onOpen={() => {}} onClose={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: "Send 5 with passkey" }));
    await waitFor(() => expect(document.body.textContent).toContain("Old data had to be woken first."));
    expect(woken).toHaveBeenCalledWith(signing.operationId);
    expect(screen.getByRole("heading").textContent).toBe("Two of two: send it");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(asked.filter((a) => a.endsWith("/prepare"))).toHaveLength(2));
    expect(signDeparture.mock.calls.map((c) => c[1])).toEqual(["BURN", "BURN"]);
  });

  it("offers the waking when joining a group from another chain, and asks no wallet for anything", async () => {
    const base = prepared(Date.now() + 60_000, { kind: "REGISTER_INTENT" as never });
    const operation = {
      ...base, ...PASSKEY, allowCredentials: [{ type: "public-key", id: "c" }], terms: null,
      consent: { signatureExpirationLedger: 1, deadline: base.expiresAt, operationId: null, amounts: { usdcAtoms: "250000000", xlmAtoms: "0" }, maxAmounts: null, sharesAtoms: null,
        minSharesAtoms: "250000000", minAmounts: null, rulesHash: HASH, allowPriced: null },
    };
    const asked = server([
      [/bridge-arrivals$/, () => json({ sources: [{ sourceDomain: 26, chainId: 5042002, sourceName: "Arc Testnet", sourceToken: "0x3600000000000000000000000000000000000000", minutes: 1 }], arrivals: [] })],
      [/preview$/, () => json({ sharesAtoms: "250000000", takes: { usdcAtoms: "250000000", xlmAtoms: "0" }, priced: false, band: null, valueAtoms: null, heldAtoms: null })],
      [/chain-deposits$/, () => json({ id: HASH, groupId: GROUP, receiver: RECEIVER, expiresAt: Math.floor(Date.now() / 1000) + 3600, operation })],
      [/signature$/, () => refusal("RESTORE_NEEDED", 409)],
    ]);
    const woken = vi.fn();
    setRestoreNeededHandler(woken);
    render(<GroupFromChain groupId={GROUP} name="Lisbon trip" member={ACCOUNT} now={Date.now()} onClose={() => {}}
      group={{ status: "READY", newDepositsEnabled: true, mode: "USDC_ONLY" } as unknown as AssetGroupDto}
      rules={{ hash: HASH, paused: false, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), members: [{ address: ACCOUNT }] } as unknown as AssetTermsView["active"]} />);
    await userEvent.type(await screen.findByLabelText("USDC"), "25");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    const add = await screen.findByRole("button", { name: "Add 25 with passkey" });
    await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false));
    await userEvent.click(add);
    await waitFor(() => expect(document.body.textContent).toContain("Old data had to be woken first."));
    expect(woken).toHaveBeenCalledWith(operation.operationId);
    expect(asked.some((a) => a.endsWith("/burn"))).toBe(false);
    expect(screen.getByRole("button", { name: "Add 25 with passkey" })).toBeTruthy();
  });
});
