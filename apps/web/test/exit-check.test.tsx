// @vitest-environment jsdom
/** The exit check: it says no more than the rehearsal did, reads only while somebody looks, and offers only real ways. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import type { ExitCheck } from "@sync-stellar/schemas";
import { pageGeometry } from "../src/lib/orbit.ts";
import { ExitOrbit, ExitPill } from "../src/views/exit-check/ExitCheck.tsx";
import { crowd, exitLayout, seats } from "../src/views/exit-check/layout.ts";
import { exitView, money } from "../src/views/exit-check/model.ts";
import { at, check, GROUP, input, ME, NOW, people, viewOf } from "../src/views/exit-check/story-data.ts";
import { POLL_MS, SLOW_AFTER_MS, SLOW_MS, useExitCheck } from "../src/views/exit-check/useExitCheck.ts";
import { GroupView } from "../src/views/Group.tsx";
import { json, refusal } from "./helpers.ts";

const all = (view: ReturnType<typeof viewOf>) => JSON.stringify(view);

describe("what it says", () => {
  it("says everyone could leave only when every member and holder could or has nothing in, and one could", () => {
    expect(viewOf().title).toBe("Everyone could leave");
    expect(viewOf({ states: ["could", "empty", "empty", "could"] }).title).toBe("Everyone could leave");
    expect(viewOf({ states: ["empty", "empty", "empty", "empty"] }).title).toBe("Nothing to take out");
  });

  it.each([
    ["one not checked", { states: ["could", "could", "unknown", "could"] }],
    ["the reader not checked", { states: ["unknown", "could", "could", "could"] }],
    ["a holder who left not checked", { states: ["could", "could", "could", "could"], left: ["unknown"] }],
    ["a holder who left could not", { states: ["could", "could", "could", "could"], left: ["cant"] }],
    ["another could not", { states: ["could", "cant", "could", "could"] }],
    ["an old result", { result: { old: true } }],
    ["older than 26 hours whatever the flag says", { result: { checkedAt: at(-27 * 60), old: false } }],
    ["a failed rehearsal", { result: { failed: "TIMED_OUT" as const } }],
    ["nothing rehearsed", { result: null }],
    ["a row that could while the reader's own could not", { states: ["could", "could", "could", "could"], own: { state: "CANNOT_LEAVE" as const, reasons: ["WRONG_CODE" as const] } }],
  ])("does not say everyone with %s", (_, made) => {
    expect(viewOf(made).title).not.toBe("Everyone could leave");
    expect(viewOf(made).state).not.toBe("all");
  });

  it("does not say there is nothing to take out once money has come in after the check", () => {
    const view = viewOf({ states: ["empty", "empty", "empty", "empty"] }, { held: true });
    expect([view.state, view.title, view.line]).toEqual(["unknown", "Not checked", "Money came in after the last check."]);
    expect(view.people.map((p) => p.word)).toEqual(["Not checked", "Not checked", "Not checked", "Not checked"]);
    expect(view.main).toMatchObject({ type: "ask", label: "Check now" });
    // A check that saw money stands.
    expect(viewOf({}, { held: true }).title).toBe("Everyone could leave");
  });

  it("does not say everyone while checking, offline or unreadable", () => {
    expect(viewOf({}, {}, 4, { checking: true }).title).toBe("Checking");
    expect(viewOf({}, { offline: true }).title).toBe("Offline");
    expect(exitView(input(null, { unread: true }))!.title).toBe("Not checked");
    for (const view of [viewOf({}, { offline: true }), exitView(input(null, { unread: true }))!]) {
      expect(view.people.map((p) => p.kind)).toEqual(["unknown", "unknown", "unknown", "unknown"]);
      expect(view.people.some((p) => p.amounts !== null)).toBe(false);
    }
  });

  it("reads a member who joined after the rehearsal as not checked", () => {
    const view = viewOf({ states: ["could", "could", "could"] }, {}, 4);
    expect(view.title).toBe("Not checked");
    expect(view.line).toBe("Noor wasn’t checked.");
  });

  it("reads a state or reason it does not know as not checked", () => {
    const data = check();
    (data.result!.members[1] as { state: string }).state = "MAYBE";
    expect(exitView(input(data))!.state).toBe("unknown");
    const own = check({ states: ["cant", "could", "could", "could"], own: { reasons: ["SOMETHING_NEW" as never] } });
    const view = exitView(input(own))!;
    expect(view.people[0]!.word).toBe("Not checked");
    expect(view.title).toBe("Not checked");
  });

  it("shows nothing where it is off, there is no vault or the group is the earlier kind", () => {
    for (const status of ["OFF", "NO_VAULT", "OLDER_VAULT"] as const) expect(exitView(input(check({}, { status, result: null })))).toBeNull();
  });

  it("says an amount that was not read is not known, never 0", () => {
    expect(money(null, ["USDC", "XLM"])).toBe("Not known");
    expect(viewOf({ own: { amounts: null } }).people[0]!.amounts).toBe("Not known");
    expect(money({ usdcAtoms: "10000000", xlmAtoms: "0" }, ["USDC"])).toBe("1 USDC");
    // A coin the group is not said to hold is still money.
    expect(money({ usdcAtoms: "0", xlmAtoms: "5000000" }, ["USDC"])).toBe("0 USDC and 0.5 XLM");
  });

  it("never gives another member an amount or a reason", () => {
    const view = viewOf({ states: ["could", "cant", "could", "could"] });
    for (const p of view.people.slice(1)) expect([p.amounts, p.reasons, p.unqueued]).toEqual([null, [], null]);
    expect(view.line).toBe("Only Ravi can see why.");
  });

  it("never calls anything safe, secure, guaranteed or protected", () => {
    const views = [viewOf(), viewOf({ states: ["cant", "cant", "unknown", "empty"] }), viewOf({ result: null }), viewOf({}, { offline: true })];
    for (const view of views) expect(all(view)).not.toMatch(/safe|secure|guarantee|protect/i);
  });

  it.each([
    ["WITHDRAWAL_QUEUED", "See it", `#/g/${GROUP}/vault`],
    ["POOL_CANNOT_PAY", "Take out", `#/g/${GROUP}/vault?leave`],
  ] as const)("for %s offers %s", (reason, label, href) => {
    expect(viewOf({ states: ["cant"], own: { reasons: [reason] } }, {}, 1).main).toEqual({ type: "link", label, href });
  });

  it("offers no button where the app has no way: a missing passkey, or a share worth nothing", () => {
    for (const reason of ["NO_PASSKEY_RULE", "WORTH_NOTHING"] as const) expect(viewOf({ states: ["cant"], own: { reasons: [reason] } }, {}, 1).main).toBeNull();
    for (const reason of ["FEE_OVER_CEILING", "PAYER_UNAVAILABLE", "ENTRY_ARCHIVED", "WRONG_CODE"] as const) {
      expect(viewOf({ states: ["cant"], own: { reasons: [reason] } }, {}, 1).main).toMatchObject({ type: "ways", reason });
    }
  });

  it("says the first of several reasons and messages only a contact", () => {
    const view = viewOf({ states: ["cant"], own: { reasons: ["POOL_CANNOT_PAY", "WITHDRAWAL_QUEUED"] } }, {}, 1);
    expect(view.line).toBe("A withdrawal of yours is still waiting.");
    expect(viewOf({ states: ["could", "cant"] }, { chatOf: () => null }, 2).main).toBeNull();
    expect(viewOf({ states: ["could", "cant"] }, {}, 2).main).toMatchObject({ type: "link", label: "Message Ravi" });
  });

  it("waits until it may be asked again", () => {
    expect(viewOf({}, {}, 4, { canAskAt: at(3) }).main).toEqual({ type: "ask", label: "Again in 3 min", disabled: true });
    expect(viewOf({}, {}, 4, { canAskAt: at(-1) }).main).toEqual({ type: "ask", label: "Check again", disabled: false });
  });
});

describe("where people stand", () => {
  const sizes = [[390, 844, true], [390, 667, true], [1160, 900, false], [760, 700, false], [1024, 768, false]] as const;
  it.each(sizes)("keeps six places on a %i by %i page, clear of each other and of the orb", (width, height, narrow) => {
    const layout = exitLayout(pageGeometry(width, height, 70, narrow));
    for (const count of [1, 2, 3, 4, 5, 6]) {
      const places = seats(count, layout);
      for (const [i, p] of places.entries()) {
        expect(p.x - layout.r).toBeGreaterThanOrEqual(0);
        expect(p.x + layout.r).toBeLessThanOrEqual(width);
        expect(Math.hypot(p.x - layout.center.x, p.y - layout.center.y)).toBeGreaterThanOrEqual(layout.main / 2 + layout.r);
        for (const q of places.slice(i + 1)) expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeGreaterThan(2 * layout.r + 20);
      }
    }
  });

  it("gathers the rest of sixteen under one place, those who could not first and the reader always", () => {
    const view = viewOf({ states: ["could", ...Array.from({ length: 12 }, () => "could"), "cant", "unknown", "cant"] }, {}, 16);
    const { shown, rest } = crowd(view.people);
    expect(shown).toHaveLength(5);
    expect(rest).toHaveLength(11);
    expect(shown[0]!.me).toBe(true);
    expect(shown.filter((p) => p.kind === "cant")).toHaveLength(2);
    expect(crowd(view.people.slice(0, 6)).rest).toHaveLength(0);
  });
});

describe("the people around the orb", () => {
  const layout = exitLayout(pageGeometry(1160, 900, 70, false));
  const show = (view = viewOf(), over: Partial<Parameters<typeof ExitOrbit>[0]> = {}) =>
    render(<ExitOrbit view={view} layout={layout} asking={false} askFailed={null} onAsk={() => {}} onBack={() => {}} {...over} />);
  afterEach(cleanup);

  it("says each person's state in words, on the face and aloud", () => {
    show(viewOf({ states: ["could", "cant", "unknown", "empty"] }));
    for (const name of [/^You Could leave/, "Ravi Couldn’t", "Mei Not checked", "Noor Nothing in"]) expect(screen.getByRole("button", { name })).toBeTruthy();
  });

  it("reaches all sixteen through the list and comes back from a person to it", () => {
    show(viewOf({}, {}, 16));
    fireEvent.click(screen.getByRole("button", { name: /11 more here/ }));
    const list = screen.getByRole("dialog", { name: "Everyone" });
    expect(within(list).getAllByRole("button", { name: / Could leave/ })).toHaveLength(16);
    fireEvent.click(within(list).getByRole("button", { name: "Zed Could leave" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Zed" })).getByRole("button", { name: "Back" }));
    expect(screen.getByRole("dialog", { name: "Everyone" })).toBeTruthy();
  });

  it("asks once when asked, and not while it is asking or too soon", () => {
    const onAsk = vi.fn();
    const view = show(viewOf(), { onAsk });
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(onAsk).toHaveBeenCalledTimes(1);
    view.rerender(<ExitOrbit view={viewOf({}, {}, 4, { canAskAt: at(5) })} layout={layout} asking={false} askFailed="lost" onAsk={onAsk} onBack={() => {}} />);
    expect((screen.getByRole("button", { name: "Again in 5 min" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("No answer came back. It may have started.")).toBeTruthy();
  });

  it("names the way in by what was found", () => {
    render(<ExitPill view={viewOf()} onOpen={() => {}} />);
    expect(screen.getByRole("button", { name: "Exit check: Everyone could leave 9 min ago" })).toBeTruthy();
  });
});

describe("reading", () => {
  let reads = 0;
  let posts: string[] = [];
  let answer: () => Response | Promise<Response>;
  let post: () => Response | Promise<Response>;
  const running = check({}, { checking: true });
  const done = check();
  let hidden = false;
  beforeEach(() => {
    reads = 0;
    posts = [];
    hidden = false;
    answer = () => json(done);
    post = () => json(running);
    vi.useFakeTimers({ now: NOW });
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => (hidden ? "hidden" : "visible"));
    vi.stubGlobal("fetch", vi.fn(async (_: string, init?: RequestInit) => {
      if (init?.method === "POST") { posts.push(String((init.headers as Record<string, string>)["idempotency-key"])); return post(); }
      reads += 1;
      return answer();
    }));
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const mount = async (active = true) => {
    const hook = renderHook(({ on }) => useExitCheck(GROUP, on), { initialProps: { on: active } });
    await pass(0);
    return hook;
  };

  it("reads once when nothing is running, and never when not looked at", async () => {
    await mount(false);
    await pass(60_000);
    expect(reads).toBe(0);
    cleanup();
    const hook = await mount();
    await pass(60_000);
    expect(reads).toBe(1);
    expect(hook.result.current.data?.result).toBeTruthy();
  });

  it("asks every few seconds while somebody's check runs, then more slowly, and stops when it ends", async () => {
    answer = () => json(running);
    const hook = await mount();
    await pass(POLL_MS * 3);
    expect(reads).toBe(4);
    await pass(SLOW_AFTER_MS);
    const before = reads;
    await pass(SLOW_MS * 2);
    expect(reads - before).toBe(2);
    answer = () => json(done);
    await pass(SLOW_MS);
    const ended = reads;
    await pass(60_000);
    expect(reads).toBe(ended);
    expect(hook.result.current.data?.checking).toBe(false);
  });

  it("stops while the page is hidden and when it is left", async () => {
    answer = () => json(running);
    const hook = await mount();
    hidden = true;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await pass(60_000);
    expect(reads).toBe(1);
    hidden = false;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await pass(0);
    expect(reads).toBe(2);
    hook.rerender({ on: false });
    await pass(60_000);
    expect(reads).toBe(2);
  });

  it("keeps nothing older after a failed read, and goes on asking while a check was running", async () => {
    answer = () => json(running);
    const hook = await mount();
    answer = () => refusal("INTERNAL", 500);
    await pass(POLL_MS);
    expect(hook.result.current.data).toBeNull();
    expect(hook.result.current.unread).toBe(true);
    answer = () => json(done);
    await pass(POLL_MS);
    expect(hook.result.current.data?.checking).toBe(false);
  });

  it("is absent where the server has no such thing", async () => {
    answer = () => refusal("CAPABILITY_UNAVAILABLE", 503);
    expect((await mount()).result.current.absent).toBe(true);
  });

  it("says a refused ask was not started", async () => {
    const hook = await mount();
    post = () => refusal("RATE_LIMITED", 429);
    await act(async () => { hook.result.current.ask(); });
    await pass(20_000);
    expect(hook.result.current.askFailed).toBe("refused");
    expect(hook.result.current.data?.checking).toBe(false);
  });

  it("after a lost answer reads what happened and asks again with the same key", async () => {
    const hook = await mount();
    post = () => Promise.reject(new TypeError("Failed to fetch"));
    await act(async () => { hook.result.current.ask(); });
    await pass(0);
    expect(hook.result.current.askFailed).toBe("lost");
    expect(reads).toBe(2);
    post = () => json(running);
    answer = () => json(running);
    await act(async () => { hook.result.current.ask(); });
    await pass(0);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toBe(posts[0]);
    expect(hook.result.current.data?.checking).toBe(true);
  });

  it("reads nothing while offline", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const hook = await mount();
    expect(reads).toBe(0);
    expect(hook.result.current.offline).toBe(true);
  });
});

describe("in the group's orbit", () => {
  const member = people(2).map((p, i) => ({ ...p, role: i ? "MEMBER" : "CREATOR", smartAccount: null }));
  const group = {
    groupId: GROUP, status: "READY", newDepositsEnabled: true, mode: "MIXED", baseAsset: "USDC", interfaceVersion: 1, registryVersion: 1,
    assets: [], founders: [], pricedDepositDeployed: false, contracts: [],
  };
  let vault: unknown;
  let answer: ExitCheck;
  let paths: string[];
  beforeEach(async () => {
    const { group: made } = await import("../src/views/group/decisions-tab/story-data.ts");
    // The made-up check has a date, and a day later the app rightly calls it old. Only the clock's date stands still.
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    vault = made({ groupId: GROUP });
    answer = check({ states: ["could", "could"] });
    paths = [];
    location.hash = `#/g/${GROUP}/map`;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const path = new URL(String(url), "http://localhost").pathname;
      paths.push(path);
      if (path.endsWith(`/groups/${GROUP}`)) return json({ group: { id: GROUP, chainGroupId: "11".repeat(32), name: "Lisbon", createdBy: ME }, members: member });
      if (path.endsWith("/asset-vault")) return vault ? json(vault) : refusal("CAPABILITY_UNAVAILABLE", 503);
      if (path.endsWith("/exit-check")) return json(answer);
      return refusal("CAPABILITY_UNAVAILABLE", 503);
    }));
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });
  const page = () => render(<GroupView groupId={GROUP} tab="map" me={ME} onAccessLost={() => {}} open={() => () => {}} />);
  const room = () => document.querySelector(".room")!;

  it("opens from the pill, and Escape shuts the sheet, then the people, then the orbit", async () => {
    expect(group.mode).toBe("MIXED");
    page();
    fireEvent.click(await screen.findByRole("button", { name: /^Exit check: Everyone could leave/ }));
    expect(room().getAttribute("data-exit")).toBe("on");
    fireEvent.click(screen.getByRole("button", { name: /^You Could leave/ }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(room().getAttribute("data-exit")).toBe("on");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(room().getAttribute("data-exit")).toBe("off");
    expect(location.hash).toBe(`#/g/${GROUP}/map`);
    expect(document.activeElement?.className).toBe("exit-pill");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(location.hash).toBe(`#/g/${GROUP}/chat`));
  });

  it("shows nothing of it where it is off", async () => {
    answer = check({ result: null }, { status: "OFF", notProven: [] });
    page();
    await waitFor(() => expect(paths.some((p) => p.endsWith("/exit-check"))).toBe(true));
    // The button waits for the answer, then goes.
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Exit check/ })).toBeNull());
  });

  it("never asks for a group of the earlier kind", async () => {
    vault = null;
    page();
    await screen.findByRole("heading", { level: 1, name: "Lisbon" });
    await act(() => new Promise((done) => setTimeout(done, 50)));
    expect(paths.some((p) => p.endsWith("/exit-check"))).toBe(false);
  });
});

// Kept so that the answer the tests are made of is the answer the server's schema allows.
it("builds answers the shared schema reads", async () => {
  const { exitCheckSchema } = await import("@sync-stellar/schemas");
  const made: ExitCheck = check({ left: ["cant"] });
  expect(exitCheckSchema.safeParse(made).success).toBe(true);
  expect(people(16)).toHaveLength(16);
  expect(ME).toBe(people(1)[0]!.userId);
});
