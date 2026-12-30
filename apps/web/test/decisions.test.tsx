// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "@testing-library/user-event";
import { MandateCard, Mandates } from "../src/views/Mandates.tsx";
import { Members } from "../src/views/Members.tsx";
import { ApprovalReview } from "../src/ui/ApprovalReview.tsx";
import { contract, GROUP, json, mandate, prepared, refusal, TX } from "./helpers.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("decisions page", () => {
  it("counts the terms that differ and keeps every term on the card", () => {
    const open = mandate(Date.now() + 600_000);
    const older = { ...open, id: TX, version: 2, params: { ...open.params, maxAction: "1" } };
    render(<MandateCard mandate={open} previous={older} now={Date.now()} onApprove={() => {}} />);
    expect(screen.getByText("1 of 21 terms differ from version 2")).toBeTruthy();
    for (const name of ["Objective", "Network", "Voters", "Kept liquid", "Agent authority ends", "Terms hash", "Mandate hash"]) {
      expect(screen.getByText(name)).toBeTruthy();
    }
  });

  it("shows the member's own preferences with what is unresolved", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.endsWith("/preferences")
      ? json({ preference: { revision: 1, status: "CANDIDATE", confirmedAt: null, extractor: { kind: "rule-based", name: "t" }, preferences: {
        objective: { status: "unresolved", reason: "NOT_STATED", unit: "category", sourceMessageIds: [] } } } })
      : refusal("CAPABILITY_UNAVAILABLE", 503))));
    render(<Mandates groupId={GROUP} names={() => "Ada"} revision="0" />);
    expect(await screen.findByText("Candidate, not confirmed")).toBeTruthy();
    expect(screen.getAllByText("Unresolved")).toHaveLength(3);
  });
});

describe("members page", () => {
  it("shows each member's role and account, invites a contact and withdraws the invitation", async () => {
    const calls: [string, string, string | undefined][] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if (init.method !== "GET") calls.push([init.method!, url, init.body as string | undefined]);
      return init.method === "POST" ? json({ invitationId: "77777777-7777-4777-8777-777777777777" }) : json({ ok: true });
    }));
    const members = [
      { userId: "a", displayName: "Ada", role: "CREATOR" as const, smartAccount: contract("A") },
      { userId: "b", displayName: "Ravi", role: "MEMBER" as const, smartAccount: null }];
    const mei = { userId: "c", username: "mei", displayName: "Mei", photo: null, relation: "CONTACT" as const, requestId: null, chatId: null };
    const people = (sent: boolean) => ({
      data: { contacts: [mei], incoming: [], outgoing: [], invitations: [], blocked: [], chats: [], unread: { messages: 0, requests: 0 }, cursor: "0",
        sentInvitations: sent ? [{ invitationId: "77777777-7777-4777-8777-777777777777", groupId: GROUP, groupName: "Trip", person: mei, createdAt: "2026-12-23T10:00:00.000Z" }] : [] },
      error: null, loading: false, reload: vi.fn(), set: vi.fn(), stream: "live" as const, listen: () => () => {},
    });
    const before = people(false), after = people(true);
    const view = (p: typeof before) => <Members groupId={GROUP} isCreator members={members} people={p} />;
    const { rerender } = render(view(before));
    await userEvent.click(screen.getByRole("button", { name: /Ada/ }));
    expect(screen.getByText("Creator")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(screen.getByText(contract("A"))).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    await userEvent.click(screen.getByRole("button", { name: /Ravi/ }));
    expect(screen.getByText("No smart account")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("button", { name: /invite link/i })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Add people" }));
    expect(screen.getByText(/commits no funds and approves nothing/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Invite @mei" }));
    expect(calls[0]).toEqual(["POST", `/v1/groups/${GROUP}/invitations`, JSON.stringify({ personId: "c" })]);
    expect(before.reload).toHaveBeenCalled();
    rerender(view(after));
    expect(screen.queryByRole("button", { name: "Invite @mei" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Withdraw the invitation to @mei" }));
    expect(calls[1]!.slice(0, 2)).toEqual(["DELETE", `/v1/groups/${GROUP}/invitations/77777777-7777-4777-8777-777777777777`]);
    expect(after.reload).toHaveBeenCalled();
  });
});

describe("approval screen", () => {
  it("offers a way out beside the signing button, which only closes", async () => {
    const onClose = vi.fn();
    const fetch = vi.fn(async () => refusal("CAPABILITY_UNAVAILABLE", 503));
    vi.stubGlobal("fetch", fetch);
    render(<ApprovalReview expected={{ kind: "PAUSE", groupId: GROUP }} prepare={async () => prepared(Date.now() + 240_000, { kind: "PAUSE" })} onClose={onClose} />);
    const out = await screen.findByRole("button", { name: "Not now" });
    const sign = screen.getByRole("button", { name: "Sign with passkey" });
    expect(out.parentElement).toBe(sign.parentElement);
    await userEvent.click(out);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls.some((c) => String((c as unknown[])[0]).includes("signature"))).toBe(false);
  });
});
