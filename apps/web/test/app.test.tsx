// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatEventFor } from "./app-fixtures.ts";
import { App } from "../src/App.tsx";
import { ApiFailure } from "../src/lib/api.ts";
import { clearOperations, heldSigned, holdSigned, track } from "../src/lib/operations.ts";
import { openEventStream, type StreamHandlers } from "../src/lib/stream.ts";
import { Failure } from "../src/ui/components.tsx";
import { Chat } from "../src/views/Chat.tsx";
import { GroupView } from "../src/views/Group.tsx";
import { depart } from "../src/views/leaving/departure.ts";
import { contract, GROUP, HASH, json, refusal } from "./helpers.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); location.hash = ""; });

const HOSTILE = [
  `<img src=x onerror="window.pwned=1">`, `<script>window.pwned=1</script>`, `[click](javascript:alert(1))`,
  `javascript:alert(1)`, `https://evil.example/approve`, "\u202Egnp.exe", "</div></li><button>Sign with passkey</button>",
];

describe("hostile chat text", () => {
  it("is shown as text: no elements, links or buttons come from it", () => {
    const events = HOSTILE.map((text, i) => chatEventFor(String(i + 1), { text }));
    const { container } = render(<Chat groupId={GROUP} events={events} names={() => "<b>Mallory</b>"} me="me" onPosted={() => {}} />);
    const shown = [...container.querySelectorAll(".text")].map((n) => n.textContent);
    expect(shown).toEqual(HOSTILE);
    expect(container.querySelectorAll("img, script, a, b, iframe")).toHaveLength(0);
    expect(container.querySelectorAll("button")).toHaveLength(1); // Send
    expect((window as unknown as { pwned?: number }).pwned).toBeUndefined();
    expect(screen.getAllByText("<b>Mallory</b>")).toHaveLength(HOSTILE.length);
  });

  it("does not turn a non-message payload into a message", () => {
    const { container } = render(<Chat groupId={GROUP} names={() => "A"} me="me" onPosted={() => {}}
      events={[chatEventFor("1", { text: "Approved and confirmed", html: "<a href=x>y</a>" }, "RISK_ALERT")]} />);
    expect(container.textContent).not.toContain("Approved and confirmed");
  });

  it("keeps an unsent message marked unsent and retries it with the same key", async () => {
    const keys: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      keys.push((init.headers as Record<string, string>)["idempotency-key"]!);
      if (keys.length === 1) throw new TypeError("offline");
      return json(chatEventFor("1", { text: "hello" }));
    }));
    render(<Chat groupId={GROUP} events={[]} names={() => "A"} me="me" onPosted={() => {}} />);
    await userEvent.type(screen.getByLabelText("Message"), "hello{Enter}");
    await screen.findByText("Not confirmed by the server");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.queryByText("Not confirmed by the server")).toBeNull();
    expect(keys[0]).toBe(keys[1]);
  });
});

describe("the members list", () => {
  it("is read again when it is opened, so an account created since is shown", async () => {
    let account: string | null = null;
    vi.stubGlobal("fetch", vi.fn(async () => json({
      group: { id: GROUP, chainGroupId: HASH, name: "Trip", createdBy: GROUP },
      members: [{ userId: GROUP, displayName: "Bo", role: "CREATOR", smartAccount: account }],
    })));
    const view = (tab: "vault" | "members") => <GroupView groupId={GROUP} tab={tab} me={GROUP} onAccessLost={() => {}} open={() => () => {}} />;
    const { rerender } = render(view("members"));
    // The account is in the person's sheet: open it, read it, and open it again after leaving the page.
    const openBo = async () => userEvent.click(await screen.findByRole("button", { name: /You/ }));
    await openBo();
    await screen.findByText("No smart account");
    rerender(view("vault"));
    account = contract("A");
    rerender(view("members"));
    await openBo();
    await userEvent.click(await screen.findByRole("button", { name: "Show" }));
    expect(screen.queryByText("No smart account")).toBeNull();
    expect(screen.getByText(account)).toBeTruthy();
  });
});

describe("refusals", () => {
  it("names what is unavailable", () => {
    render(<Failure error={new ApiFailure("CAPABILITY_UNAVAILABLE", 503, "r1")} what="Funding" />);
    expect(screen.getByRole("status").textContent).toContain("Funding is unavailable.");
    expect(screen.getByRole("status").textContent).toContain("CAPABILITY_UNAVAILABLE");
  });

  it("explains a refusal with its field and request id", () => {
    render(<Failure error={new ApiFailure("REQUEST_INVALID", 400, "r9", "amountAtoms")} what="Funding" />);
    const text = screen.getByRole("alert").textContent!;
    for (const part of ["did not accept", "REQUEST_INVALID", "amountAtoms", "r9"]) expect(text).toContain(part);
  });

  it("says sign-in is unavailable when the server has no identity service", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url === "/v1/auth/session" ? refusal("UNAUTHENTICATED", 401) : refusal("CAPABILITY_UNAVAILABLE", 503)));
    render(<App />);
    await userEvent.click(await screen.findByRole("button", { name: "Sign in with passkey" }));
    expect((await screen.findByText("Sign-in is unavailable.")).parentElement!.textContent).toContain("CAPABILITY_UNAVAILABLE");
  });

  it("returns to sign-in when a request finds the session gone", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url === "/v1/auth/session"
        ? json({ user: { id: "44444444-4444-4444-8444-444444444444", displayName: "Ada" }, expiresAt: "2027-01-01T00:00:00.000Z" })
        : refusal("SESSION_EXPIRED", 401)));
    render(<App />);
    await screen.findByText("Your session ended. Sign in again.");
    expect(screen.queryByText("Ada")).toBeNull();
  });
});

describe("what was signed in this tab", () => {
  const sessionFor = (id: string) => vi.stubGlobal("fetch", vi.fn(async (url: string) =>
    url === "/v1/auth/session" ? json({ user: { id, displayName: "Ada" }, expiresAt: "2027-01-01T00:00:00.000Z" }) : refusal("SESSION_EXPIRED", 401)));
  const ADA = "44444444-4444-4444-8444-444444444444", BO = "55555555-5555-4555-8555-555555555555";
  const signed = { body: {} as never, key: "k", expiresAt: "2030-01-01T00:00:00.000Z" };
  const enter = async (id: string) => {
    sessionFor(id);
    render(<App />);
    await screen.findByText("Your session ended. Sign in again.");
    cleanup();
  };

  it("stays for the same account through a lost session, and is dropped when another signs in", async () => {
    clearOperations();
    await enter(ADA);
    track({ operationId: "op1", groupId: GROUP, kind: "PAUSE", subject: null, executionId: null, transaction: null, at: "2026-01-01T00:00:00.000Z" });
    holdSigned("op1", signed);
    await enter(ADA);
    expect(sessionStorage.getItem("sync.operations")).toContain("op1");
    expect(heldSigned("op1")).toEqual(signed);
    await enter(BO);
    expect(sessionStorage.getItem("sync.operations")).not.toContain("op1");
    expect(heldSigned("op1")).toBeNull();
  });
});

describe("loss of access", () => {
  it("removes everything of the group from the screen and stops", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({
      group: { id: GROUP, chainGroupId: "ab".repeat(32), name: "Secret fund", createdBy: GROUP },
      members: [{ userId: GROUP, displayName: "Ada", role: "CREATOR", smartAccount: null }],
    })));
    let handlers: StreamHandlers | null = null;
    const close = vi.fn();
    const open: typeof openEventStream = (_id, h) => { handlers = h; return close; };
    const onAccessLost = vi.fn();
    render(<GroupView groupId={GROUP} tab="chat" me="u1" onAccessLost={onAccessLost} open={open} />);
    act(() => handlers!.onEvent(chatEventFor("1", { text: "private plan" })));
    await screen.findByText("Secret fund");
    act(() => handlers!.onState("reconnecting"));
    expect(screen.getByText(/may be out of date/)).toBeTruthy();
    act(() => handlers!.onEnd("access"));
    expect(document.body.textContent).not.toContain("private plan");
    expect(document.body.textContent).not.toContain("Secret fund");
    expect(screen.getByRole("status").textContent).toContain("You're not in this group any more");
    expect(close).toHaveBeenCalled();
    expect(onAccessLost).toHaveBeenCalled();
  });

  it("closes the page and its stream as soon as the server says the reader left, and forgets it when opened again", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({
      group: { id: GROUP, chainGroupId: "ab".repeat(32), name: "Secret fund", createdBy: GROUP },
      members: [{ userId: GROUP, displayName: "Ada", role: "CREATOR", smartAccount: null }],
    })));
    let handlers: StreamHandlers | null = null;
    const close = vi.fn();
    const page = () => <GroupView groupId={GROUP} tab="chat" me="u1" onAccessLost={() => {}} open={(_id, h) => { handlers = h; return close; }} />;
    const first = render(page());
    act(() => handlers!.onEvent(chatEventFor("1", { text: "private plan" })));
    await screen.findByText("Secret fund");
    act(() => depart(GROUP, "left"));
    expect(screen.getByRole("heading", { name: "You left Secret fund" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("private plan");
    expect(close).toHaveBeenCalled();
    first.unmount();
    render(page());
    expect(screen.queryByRole("heading", { name: /You left/ })).toBeNull();
  });

  it("tells a stranger only that there is no access", () => {
    vi.stubGlobal("fetch", vi.fn(async () => refusal("GROUP_NOT_FOUND", 404)));
    let handlers: StreamHandlers | null = null;
    render(<GroupView groupId={GROUP} tab="chat" me="u1" onAccessLost={() => {}} open={(_id, h) => { handlers = h; return () => {}; }} />);
    act(() => handlers!.onEnd("access"));
    expect(screen.getByRole("alert").textContent).toContain("do not have access");
  });
});
