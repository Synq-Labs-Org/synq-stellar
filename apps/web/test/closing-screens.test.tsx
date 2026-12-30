// @vitest-environment jsdom
/** LOCAL_UNIT. Closing an account: what is said when it cannot be read, and that nothing is asked twice or claimed early. */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloseAccount } from "../src/views/closing/CloseAccount.tsx";
import { CloseDialog } from "../src/views/closing/CloseDialog.tsx";
import { ClosingBanner } from "../src/views/closing/ClosingBanner.tsx";
import * as made from "../src/views/closing/made-up.ts";
import { json, refusal } from "./helpers.ts";

vi.mock("../src/lib/signing.ts", () => ({
  login: async () => {
    if (cancelled) throw new DOMException("no", "NotAllowedError");
    return { challengeId: "11111111-1111-4111-8111-111111111111", credential: { type: "ASSERTION", credentialId: "a", clientDataJSON: "a", authenticatorData: "a", signature: "a" } };
  },
}));
let cancelled = false;

type Answer = () => Response | Promise<Response>;
let calls: { call: string; body: unknown }[] = [];
let answers: Record<string, Answer[]> = {};
const on = (call: string, ...list: Answer[]) => { answers[call] = list; };
const sent = (call: string) => calls.filter((c) => c.call === call);
const lost: Answer = () => Promise.reject(new TypeError("Failed to fetch"));
const CHECK = "GET /v1/me/closing/check";
const ASK = "POST /v1/me/closing";
const STATUS = "GET /v1/me/closing";
const KEEP = "DELETE /v1/me/closing";

beforeEach(() => {
  calls = []; answers = {}; cancelled = false;
  on("POST /v1/auth/step-up/challenge", () => json({ challengeId: "11111111-1111-4111-8111-111111111111", publicKey: {}, expiresAt: "2027-01-01T00:00:00.000Z" }));
  on("POST /v1/auth/step-up/verify", () => json({ ok: true }));
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const call = `${init.method ?? "GET"} ${url.split("?")[0]}`;
    calls.push({ call, body: init.body ? JSON.parse(init.body as string) : undefined });
    const list = answers[call];
    if (!list?.length) return refusal("RESOURCE_NOT_FOUND", 404);
    return (list.length > 1 ? list.shift()! : list[0]!)();
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const click = (name: string) => userEvent.click(screen.getByRole("button", { name }));
const dialog = (props: Partial<Parameters<typeof CloseDialog>[0]> = {}) => {
  const onAsked = vi.fn();
  render(<CloseDialog confirmWith={["PASSKEY"]} passkeyTooNew={false} onAsked={onAsked} onClose={vi.fn()} {...props} />);
  return onAsked;
};
const ready = async () => {
  await screen.findByRole("button", { name: "Approve with passkey" });
  for (const box of screen.getAllByRole("checkbox")) await userEvent.click(box);
};
const approve = async () => { await ready(); await click("Approve with passkey"); };

describe("the dialog", () => {
  it("says the ledger could not be read and offers no way to close", async () => {
    on(CHECK, () => refusal("READ_UNAVAILABLE", 503));
    dialog();
    expect((await screen.findByRole("alert")).textContent).toContain("could not be read");
    expect(screen.queryByRole("button", { name: "Approve with passkey" })).toBeNull();
  });

  it("lists what is open, with a way to each, and asks for no proof", async () => {
    on(CHECK, () => json(made.EVERYTHING_OPEN));
    dialog();
    expect(await screen.findByText("12.5 USDC in your wallet")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Send" }).getAttribute("href")).toBe("#/wallet/send");
    expect(screen.getByText("Closing never blocks taking money out.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve with passkey" })).toBeNull();
  });

  it("waits for both ticks when money stays behind, and sends the amounts that were shown", async () => {
    on(CHECK, () => json(made.LEFTOVER));
    on(ASK, () => json({ status: made.WAITING, check: null }));
    const onAsked = dialog();
    const button = await screen.findByRole("button", { name: "Approve with passkey" });
    await userEvent.click(screen.getByRole("checkbox", { name: "I understand. It closes in 7 days." }));
    expect(button).toHaveProperty("disabled", true);
    await userEvent.click(screen.getByRole("checkbox", { name: "Leave this behind for good." }));
    await userEvent.click(button);
    await waitFor(() => expect(onAsked).toHaveBeenCalledWith(made.WAITING));
    expect(sent(ASK).map((c) => c.body)).toEqual([{ eraseMessages: true, understood: true, leftovers: made.LEFTOVER.leftovers }]);
    expect(sent("POST /v1/auth/step-up/challenge")[0]!.body).toEqual({ step: { action: "CLOSE_ACCOUNT", target: "ERASE" } });
  });

  it("proves the choice about messages that it then sends", async () => {
    on(CHECK, () => json(made.EMPTY));
    on(ASK, () => json({ status: made.WAITING, check: null }));
    dialog();
    await ready();
    await userEvent.click(screen.getByRole("radio", { name: "Leave them" }));
    await click("Approve with passkey");
    await waitFor(() => expect(sent(ASK)).toHaveLength(1));
    expect(sent("POST /v1/auth/step-up/challenge")[0]!.body).toEqual({ step: { action: "CLOSE_ACCOUNT", target: "KEEP" } });
    expect(sent(ASK)[0]!.body).toMatchObject({ eraseMessages: false });
  });

  it("asks nothing when the passkey is not given", async () => {
    on(CHECK, () => json(made.EMPTY));
    cancelled = true;
    const onAsked = dialog();
    await approve();
    expect((await screen.findByRole("alert")).textContent).toContain("Not approved");
    expect(sent(ASK)).toEqual([]);
    expect(onAsked).not.toHaveBeenCalled();
  });

  it("claims nothing when the answer is lost, and looks it up", async () => {
    on(CHECK, () => json(made.EMPTY));
    on(ASK, lost);
    on(STATUS, () => json(made.WAITING));
    const onAsked = dialog();
    await approve();
    expect((await screen.findByRole("alert")).textContent).toContain("could not tell");
    expect(onAsked).not.toHaveBeenCalled();
    await click("Look again");
    await waitFor(() => expect(onAsked).toHaveBeenCalledWith(made.WAITING));
    expect(sent(ASK)).toHaveLength(1);
  });

  it("shows what arrived in the meantime instead of saying it was asked", async () => {
    on(CHECK, () => json(made.EMPTY));
    on(ASK, () => json({ status: made.OPEN, check: made.EVERYTHING_OPEN }));
    const onAsked = dialog();
    await approve();
    expect(await screen.findByRole("button", { name: "Check again" })).toBeTruthy();
    expect(onAsked).not.toHaveBeenCalled();
  });

  it("offers no approval when no passkey may give it", async () => {
    on(CHECK, () => json(made.EMPTY));
    dialog({ passkeyTooNew: true });
    await ready();
    expect(screen.getByRole("button", { name: "Approve with passkey" })).toHaveProperty("disabled", true);
    expect(screen.getByText(/at least 3 days ago/)).toBeTruthy();
  });
});

describe("the section and the banner", () => {
  it("shows nothing where closing is off", async () => {
    on(STATUS, () => json(made.OFF));
    const { container } = render(<CloseAccount />);
    await waitFor(() => expect(container.textContent).toBe(""));
  });

  it("says it does not know, not that nothing is waiting", async () => {
    on(STATUS, () => refusal("INTERNAL", 500));
    render(<CloseAccount />);
    expect((await screen.findByRole("alert")).textContent).toContain("Not known");
    expect(screen.queryByRole("button", { name: "Close my account" })).toBeNull();
  });

  it("keeps the account, and says so only when the server does", async () => {
    on(STATUS, () => json(made.WAITING));
    on(KEEP, lost, () => json(made.OPEN));
    render(<CloseAccount />);
    await screen.findByRole("heading", { name: "Closes on 1 January" });
    await click("Keep my account");
    expect((await screen.findByRole("alert")).textContent).toContain("could not tell");
    expect(screen.queryByText("Your account stays open.")).toBeNull();
    await click("Keep my account");
    expect(await screen.findByText("Your account stays open.")).toBeTruthy();
  });

  it("warns on every page only while it waits", async () => {
    on(STATUS, () => json(made.WAITING));
    render(<ClosingBanner at="#/" />);
    expect((await screen.findByRole("status")).textContent).toContain("Closes on 1 January");
    cleanup();
    on(STATUS, () => json(made.OPEN));
    const { container } = render(<ClosingBanner at="#/" />);
    await waitFor(() => expect(sent(STATUS).length).toBeGreaterThan(1));
    expect(container.textContent).toBe("");
  });
});
