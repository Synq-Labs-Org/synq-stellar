// @vitest-environment jsdom
/**
 * LOCAL_UNIT. Euros leaving the member's own account: what is asked of the passkey is held to what was typed, a refusal
 * ends before any signature, and a lost answer is looked up and never prepared again.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountSendDto } from "@sync-stellar/schemas";
import { accountSendProblems, type AskedSend } from "../src/lib/accountSend.ts";
import { ApiFailure } from "../src/lib/api.ts";
import { TOKENS } from "../src/lib/pins.ts";
import { EuroSend } from "../src/views/asset-groups/EuroSend.tsx";
import { accountSend, ASKED } from "./account-send-fixtures.ts";

afterEach(cleanup);

describe("what would be signed", () => {
  it("accepts exactly the transfer that was asked for", () => expect(accountSendProblems(accountSend(), ASKED)).toEqual([]));

  const call = accountSend().approval!.invocation;
  const withCall = (over: object): AccountSendDto => accountSend({ approval: { ...accountSend().approval!, invocation: { ...call, ...over } } });
  const arg = (at: number, value: string) => call.args.map((a, i) => (i === at ? { ...a, value } : a));
  it.each([
    ["another coin's contract", withCall({ contract: TOKENS.USDC })],
    ["another function", withCall({ function: "approve" })],
    ["another amount in the bytes", withCall({ args: arg(2, "99") })],
    ["another recipient in the bytes", withCall({ args: arg(1, ASKED.account) })],
    ["a second call under it", withCall({ subInvocations: [call] })],
    ["another recipient on the face of it", accountSend({ destination: TOKENS.USDC })],
    ["another source", accountSend({ source: TOKENS.USDC })],
    ["another amount on the face of it", accountSend({ amountAtoms: "99" })],
  ])("refuses %s", (_name, send) => expect(accountSendProblems(send, ASKED).length).toBeGreaterThan(0));

  it("refuses another person than the one chosen", () => {
    const asked: AskedSend = { ...ASKED, payee: { type: "PERSON", personId: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa" } };
    expect(accountSendProblems(accountSend(), asked)).toContain("It goes to another person than you chose.");
  });
});

describe("the send step", () => {
  const show = (calls: Partial<Parameters<typeof EuroSend>[0]["calls"]> = {}) => {
    const all = { prepare: vi.fn(async () => accountSend()), approve: vi.fn(), read: vi.fn(async () => accountSend({ state: "PENDING", approval: null })), ...calls };
    render(<EuroSend asked={ASKED} to="Ravi Example" onBack={() => {}} calls={all as never} />);
    return all;
  };
  const press = async () => {
    const button = await screen.findByRole("button", { name: "Send with passkey" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);
    fireEvent.click(button);
  };

  it("says nothing was built when the recipient cannot hold euros", async () => {
    const calls = show({ prepare: vi.fn(async () => { throw new ApiFailure("RECIPIENT_CANNOT_RECEIVE", 409, null, "TRUSTLINE"); }) });
    expect((await screen.findByRole("alert")).textContent).toContain("does not take EURC yet");
    expect((screen.getByRole("button", { name: "Send with passkey" }) as HTMLButtonElement).disabled).toBe(true);
    expect(calls.approve).not.toHaveBeenCalled();
  });

  it("says nothing was sent when old data has to be woken, and prepares afresh on asking", async () => {
    const calls = show({ approve: vi.fn(async () => { throw new ApiFailure("RESTORE_NEEDED", 409, null); }) });
    await press();
    await screen.findByText("Old data had to be woken first. Nothing was sent. Once it is awake, approve it again.");
    expect(calls.prepare).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("button", { name: "Send with passkey" });
    expect(calls.prepare).toHaveBeenCalledTimes(2);
  });

  it("asks the passkey once however often it is pressed", async () => {
    const calls = show({ approve: vi.fn(async () => accountSend({ state: "CONFIRMED", approval: null })) });
    await press();
    await screen.findByRole("heading", { name: "Sent" });
    expect(calls.approve).toHaveBeenCalledTimes(1);
    expect(calls.prepare).toHaveBeenCalledTimes(1);
  });

  it("looks a lost answer up and prepares nothing new", async () => {
    const calls = show({ approve: vi.fn(async () => { throw new ApiFailure("NETWORK"); }) });
    await press();
    await screen.findByRole("heading", { name: "We don't know yet" });
    fireEvent.click(screen.getByRole("button", { name: "Look again" }));
    await waitFor(() => expect(calls.read).toHaveBeenCalled());
    expect(calls.prepare).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Send with passkey" })).toBeNull();
  });

  it("keeps the send for another press when the passkey was closed", async () => {
    show({ approve: vi.fn(async () => { throw new DOMException("closed", "NotAllowedError"); }) });
    await press();
    await screen.findByText(/Nothing was sent/);
    expect((screen.getByRole("button", { name: "Send with passkey" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
