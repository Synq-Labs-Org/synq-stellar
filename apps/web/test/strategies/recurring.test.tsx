// @vitest-environment jsdom
/** The recurring-buy screen against FIXTURE answers: what is shown, what is signed and what is sent. */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recurringChallenge, recurringTermsHash, type RecurringBuy, type RecurringList, type RecurringTerms } from "@sync-stellar/schemas";
import { RecurringBuys } from "../../src/views/strategies/RecurringBuys.tsx";
import { recurringControls, schedulesOf } from "../../src/views/strategies/RecurringSetup.tsx";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const contract = (letter: string) => `C${letter.repeat(55)}`;
const ME = uuid(1), OTHER = uuid(2), GROUP = uuid(3), BUY = uuid(4);

const terms: RecurringTerms = {
  version: 1, id: BUY, groupId: GROUP, networkId: "0".repeat(64), vault: contract("A"), mandateHash: "1".repeat(64), epoch: 1,
  venue: contract("B"), venueWasmHash: "2".repeat(64), token: contract("D"), tokenSymbol: "XLM", tokenDecimals: 7, liquidity: "developer-controlled",
  amountPerPurchaseAtoms: "10000000", periodSecs: 3600, purchases: 3, budgetAtoms: "30000000", maxSlippageBps: 80, endsAt: 2_000_000_000, members: [ME, OTHER],
};

async function buy(over: Partial<RecurringBuy> = {}): Promise<RecurringBuy> {
  return {
    id: BUY, groupId: GROUP, termsHash: await recurringTermsHash(terms), terms, status: "PROPOSED", reason: null, proposedBy: OTHER,
    createdAt: "2026-01-01T00:00:00.000Z", approvedBy: [OTHER], spentAtoms: "0", nextOpensAt: null, history: [], ...over,
  };
}

const offer: NonNullable<RecurringList["offer"]> = {
  venue: contract("B"), tokenSymbol: "XLM", tokenDecimals: 7, liquidity: "developer-controlled", maxAmountAtoms: "200000000",
  maxBudgetAtoms: "2000000000", maxSlippageBps: 100, minPeriodSecs: 600, latestEndsAt: 2_000_000_000,
};

function show(list: RecurringList, onChange = () => {}) {
  render(<RecurringBuys resource={{ state: "ready", origin: "FIXTURE", readAt: null, data: schedulesOf(list) }}
    controls={recurringControls({ groupId: GROUP, me: ME, list, onChange })} />);
}

/** Answers by path; records what was sent. */
function server(answers: Record<string, unknown>) {
  const sent: { path: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: { body?: string }) => {
    sent.push({ path, body: init.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify(answers[path]), { status: 200, headers: { "content-type": "application/json" } });
  }));
  return sent;
}

/** A browser passkey prompt that returns fixed bytes and remembers what it was asked to sign. */
function passkey() {
  const asked: Uint8Array[] = [];
  const bytes = new Uint8Array([1, 2, 3]).buffer;
  vi.stubGlobal("PublicKeyCredential", class {});
  Object.defineProperty(navigator, "credentials", {
    configurable: true,
    value: { get: async ({ publicKey }: { publicKey: { challenge: Uint8Array } }) => {
      asked.push(publicKey.challenge);
      return { rawId: bytes, response: { clientDataJSON: bytes, authenticatorData: bytes, signature: bytes } };
    } },
  });
  return asked;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("recurring buys on screen", () => {
  it("shows the exact terms and signs a challenge it computes from them", async () => {
    const proposed = await buy();
    const sent = server({
      "/v1/account": { smartAccount: null, passkeys: [{ credentialId: "AQID", role: "OWNER", kind: "EMULATOR", active: true }], deployment: null },
      [`/v1/recurring-buys/${BUY}/approval`]: { ...proposed, status: "ACTIVE", approvedBy: [OTHER, ME] },
    });
    const asked = passkey();
    const changed = vi.fn();
    show({ buys: [proposed], offer, refused: null }, changed);

    const card = screen.getByRole("article", { name: "Recurring buy of XLM" });
    expect(within(card).getByText("Developer-controlled liquidity")).toBeTruthy();
    expect(within(card).getByText("Waiting for approvals")).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "Approve with passkey" })).toBeNull();
    await userEvent.click(within(card).getByRole("button", { name: "Review terms" }));
    expect(card.textContent).toContain("0.8% below the market price, pool fee included");
    expect(card.textContent).toContain("XLM can lose value");
    expect(card.textContent).toContain("cannot be had back. Use Deposit.");
    expect(card.textContent).toContain("withdrawing may mean selling it at the price of that moment");
    await userEvent.click(within(card).getByRole("button", { name: "Approve with passkey" }));

    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(Buffer.from(asked[0]!).toString("base64url")).toBe(await recurringChallenge(ME, proposed.termsHash));
    expect(sent.at(-1)!.body).toMatchObject({ termsHash: proposed.termsHash, credentialId: "AQID" });
  });

  it("asks no passkey for the second click of a double click on Review terms", async () => {
    server({ "/v1/account": { smartAccount: null, passkeys: [{ credentialId: "AQID", role: "OWNER", kind: "EMULATOR", active: true }], deployment: null } });
    const asked = passkey();
    show({ buys: [await buy()], offer: null, refused: null });
    await userEvent.click(screen.getByRole("button", { name: "Review terms" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve with passkey" }), { detail: 2 });
    await new Promise((r) => setTimeout(r, 50));
    expect(asked).toHaveLength(0);
  });

  it("signs nothing when the terms shown do not match the hash of the proposal", async () => {
    const sent = server({});
    const asked = passkey();
    show({ buys: [await buy({ termsHash: "f".repeat(64) })], offer: null, refused: null });
    await userEvent.click(screen.getByRole("button", { name: "Review terms" }));
    await userEvent.click(screen.getByRole("button", { name: "Approve with passkey" }));
    await screen.findByText("TERMS_MISMATCH");
    expect(asked).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("sends a stop, and offers nothing more once stopped", async () => {
    const running = await buy({ status: "ACTIVE", approvedBy: [ME, OTHER], nextOpensAt: 1_900_000_000 });
    const sent = server({ [`/v1/recurring-buys/${BUY}/stop`]: { ...running, status: "STOPPED" } });
    show({ buys: [running], offer: null, refused: "NO_WORKER" });
    expect(screen.getByText(/service that carries out purchases is not running/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Stop this recurring buy" }));
    await waitFor(() => expect(sent.map((s) => s.path)).toEqual([`/v1/recurring-buys/${BUY}/stop`]));
    cleanup();
    show({ buys: [{ ...running, status: "STOPPED", reason: "STOPPED_BY_MEMBER" }], offer: null, refused: null });
    expect(screen.getByText("A member stopped it")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("proposes the typed terms in atoms", async () => {
    const sent = server({ [`/v1/groups/${GROUP}/recurring-buys`]: await buy() });
    show({ buys: [], offer, refused: null });
    const form = screen.getByRole("form", { name: "Propose a recurring buy" });
    expect(form.textContent).toContain("XLM can lose value");
    expect(form.textContent).toContain("withdrawing may mean selling it at the price of that moment");
    await userEvent.type(screen.getByLabelText("Each purchase (USDC)"), "2.5");
    await userEvent.click(screen.getByRole("button", { name: "Propose these terms" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body).toMatchObject({ venue: offer.venue, amountPerPurchaseAtoms: "25000000", periodSecs: 86_400, purchases: 4, budgetAtoms: "100000000", maxSlippageBps: 80 });
  });
});
