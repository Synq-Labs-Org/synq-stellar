// @vitest-environment jsdom
/** LOCAL_UNIT. The server is a stub and the passkey is SIMULATED, so nothing here is evidence of either. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SwapDto } from "@sync-stellar/schemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseRoute } from "../src/App.tsx";
import { rememberSwap, setSwapPins } from "../src/lib/swaps.ts";
import { SwapView } from "../src/views/swaps/Swap.tsx";
import { json, refusal } from "./helpers.ts";
import { nodeAt, nodeSilent } from "./ledger-fixture.ts";
import { CONTRACT, FEE_TO, MEMBER, SWAP_PINS, swapWorld } from "./swap-fixtures.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

type Call = { method: string; url: string; body: Record<string, unknown> | undefined };
type Answer = (call: Call) => Response | undefined;
const balances = (xlm = "1000000000", usdc = "0") => ({ networkId: "ab".repeat(32), account: { address: MEMBER, deployed: true, balances: [{ asset: "XLM", atoms: xlm }, { asset: "USDC", atoms: usdc }] }, wallets: [] });
const available = { status: "ENABLED", reason: null, pool: swapWorld().swap.pool, contract: CONTRACT, feeRecipient: FEE_TO };

function server(table: Record<string, Answer>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const call = { method: init.method ?? "GET", url, body: init.body ? JSON.parse(init.body as string) : undefined };
    calls.push(call);
    const path = `${call.method} ${url.split("?")[0]}`;
    const answers: Record<string, Answer> = { "GET /v1/me/balances": () => json(balances()), "GET /v1/asset-swaps": () => json({ swaps: [] }), "GET /v1/swap-availability": () => json(available), ...table };
    for (const [pattern, answer] of Object.entries(answers)) {
      if (new RegExp(`^${pattern}$`).test(path)) {
        const made = answer(call);
        if (made) return made;
      }
    }
    return refusal("CAPABILITY_UNAVAILABLE", 503);
  }));
  return calls;
}

function passkey() {
  const bytes = new Uint8Array([1, 2]).buffer;
  const get = vi.fn(async () => ({ rawId: bytes, response: { clientDataJSON: bytes, authenticatorData: bytes, signature: bytes } }));
  vi.stubGlobal("PublicKeyCredential", class {});
  Object.defineProperty(navigator, "credentials", { value: { get }, configurable: true });
  return get;
}

/** The fixtures' clock is fixed; the screen's must be the same. */
const made = swapWorld();
const swap: SwapDto = made.swap;
const posts = (calls: Call[]) => calls.filter((c) => c.method === "POST").map((c) => c.url);
const click = (name: string | RegExp) => userEvent.click(screen.getByRole("button", { name }));
const text = () => document.body.textContent!;

beforeEach(() => {
  sessionStorage.clear();
  setSwapPins(SWAP_PINS);
  nodeAt();
  vi.setSystemTime(Date.parse(swap.createdAt));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

const review = (over: Record<string, Answer> = {}, state: () => SwapDto = () => swap) => server({
  [`GET /v1/asset-swaps/${swap.id}`]: () => json(state()),
  [`POST /v1/asset-swaps/${swap.id}/signing-payload`]: () => json(made.payload),
  ...over,
});

describe("the swap form", () => {
  it("fills in no amount and says a swap is possible to someone short of a coin", async () => {
    const calls = server({});
    render(<SwapView id={null} />);
    const amount = await screen.findByLabelText("Amount of XLM to give");
    expect((amount as HTMLInputElement).value).toBe("");
    await userEvent.type(amount, "500");
    await waitFor(() => expect(text()).toContain("A swap is possible once you do"));
    expect(posts(calls)).toEqual([]);
  });

  it("says why swaps are off and asks for nothing", async () => {
    const calls = server({ "GET /v1/swap-availability": () => json({ ...available, status: "UNAVAILABLE", reason: "CODE_MISMATCH" }) });
    render(<SwapView id={null} />);
    await waitFor(() => expect(text()).toContain("Nothing is wrong with your account"));
    expect((screen.getByRole("button", { name: "Get a quote" }) as HTMLButtonElement).disabled).toBe(true);
    expect(posts(calls)).toEqual([]);
  });

  it("names the coin that is short", async () => {
    server({ "POST /v1/asset-swaps": () => json({ error: { code: "NOT_ENOUGH_FUNDS", field: "XLM", requestId: "r1" } }, 409) });
    render(<SwapView id={null} />);
    await userEvent.type(await screen.findByLabelText("Amount of XLM to give"), "1");
    await waitFor(() => expect((screen.getByRole("button", { name: "Get a quote" }) as HTMLButtonElement).disabled).toBe(false));
    await click("Get a quote");
    await waitFor(() => expect(text()).toContain("Not enough XLM."));
  });

  it("waits while another swap is unsettled", async () => {
    server({ "GET /v1/asset-swaps": () => json({ swaps: [{ ...swap, state: "SUBMITTED", next: [] }] }) });
    render(<SwapView id={null} />);
    await waitFor(() => expect(text()).toContain("A swap is not settled yet"));
    expect(screen.queryByRole("button", { name: "Get a quote" })).toBeNull();
  });
});

describe("the swap review", () => {
  it("shows the exact terms and approves once with the passkey, without calling it done", async () => {
    rememberSwap(swap.id, made.asked);
    const get = passkey();
    let state: SwapDto = swap;
    const calls = review({
      [`POST /v1/asset-swaps/${swap.id}/authorizations`]: () => json((state = { ...swap, state: "SIGNED", next: ["SUBMIT"] })),
      [`POST /v1/asset-swaps/${swap.id}/submit`]: () => json((state = { ...swap, state: "SUBMITTED", next: [] })),
    }, () => state);
    render(<SwapView id={swap.id} />);
    const button = await screen.findByRole("button", { name: "Approve swap with passkey" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    for (const shown of ["You give, exactly10 XLM", "Minimum received1.13 USDC", "Network fee, exactly0.79 XLM", "Total leaving10.79 XLM", "0.30%", "1 XLM = 0.114 USDC", "1 XLM = 0.1141 USDC", swap.pool]) {
      expect(text()).toContain(shown);
    }
    await userEvent.dblClick(button);
    await waitFor(() => expect(text()).toContain("Pending"));
    expect(get).toHaveBeenCalledTimes(1);
    expect(posts(calls).filter((u) => u.endsWith("/submit"))).toHaveLength(1);
    expect(text()).not.toContain("was checked against");
    expect(document.querySelector("[data-status=confirmed]")).toBeNull();
  });

  it("asks nothing of the passkey when the entry differs from the screen", async () => {
    rememberSwap(swap.id, made.asked);
    const get = passkey();
    review({ [`POST /v1/asset-swaps/${swap.id}/signing-payload`]: () => json(swapWorld({ root: (r) => ({ ...r, sub: r.sub.slice(0, 1) }) }).payload) });
    render(<SwapView id={swap.id} />);
    await waitFor(() => expect(text()).toContain("Signing is blocked"));
    expect((screen.getByRole("button", { name: "Approve swap with passkey" }) as HTMLButtonElement).disabled).toBe(true);
    expect(get).not.toHaveBeenCalled();
  });

  it("does not sign a swap another tab started", async () => {
    const calls = review();
    render(<SwapView id={swap.id} />);
    await waitFor(() => expect(text()).toContain("not started in this tab"));
    expect(posts(calls)).toEqual([]);
  });

  it("after a lost answer asks about the same swap and signs nothing again", async () => {
    rememberSwap(swap.id, made.asked);
    const get = passkey();
    let tries = 0;
    const calls = review({
      [`POST /v1/asset-swaps/${swap.id}/authorizations`]: () => (++tries === 1 ? json("lost", 502) : json({ error: { code: "PAYMENT_STATE", requestId: "r1" } }, 409)),
      [`POST /v1/asset-swaps/${swap.id}/submit`]: () => json({ ...swap, state: "SUBMITTED", next: [] }),
    });
    render(<SwapView id={swap.id} />);
    const button = await screen.findByRole("button", { name: "Approve swap with passkey" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    await userEvent.click(button);
    await waitFor(() => expect(text()).toContain("Do not swap again"));
    await click("Ask for the result of this same swap");
    await waitFor(() => expect(posts(calls).some((u) => u.endsWith("/submit"))).toBe(true));
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("says what arrived only once it is confirmed", async () => {
    review({}, () => ({ ...swap, state: "CONFIRMED", receivedAtoms: "11340000", closed: true, next: [] }));
    render(<SwapView id={swap.id} />);
    await waitFor(() => expect(text()).toContain("You received 1.134 USDC"));
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
  });
});

it("is started by the swap form and nothing else in the app", () => {
  const root = join(__dirname, "../src");
  const callers = (readdirSync(root, { recursive: true }) as string[])
    .filter((file) => /\.tsx?$/.test(file) && /"(createSwap|authoriseSwap|submitSwap)"/.test(readFileSync(join(root, file), "utf8")));
  expect(callers.sort()).toEqual(["views/swaps/Swap.tsx", "views/swaps/SwapReview.tsx"]);
});

it("has its own address in the app", () => {
  expect(parseRoute("#/wallet/swap")).toEqual({ view: "wallet", page: "swap", id: null });
  expect(parseRoute(`#/wallet/swap/${"ab".repeat(32)}`)).toEqual({ view: "wallet", page: "swap", id: "ab".repeat(32) });
});

describe("when the node gives no answer for a swap", () => {
  it("refuses to sign, offers Try again, and recovers when the node answers", async () => {
    rememberSwap(swap.id, made.asked);
    const get = passkey();
    nodeSilent();
    review();
    render(<SwapView id={swap.id} />);
    await screen.findByText(/network could not be asked directly/);
    expect((screen.getByRole("button", { name: "Approve swap with passkey" }) as HTMLButtonElement).disabled).toBe(true);
    expect(get).not.toHaveBeenCalled();
    nodeAt();
    await click("Try again");
    await waitFor(() => expect((screen.getByRole("button", { name: "Approve swap with passkey" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("blocks signing if the node goes silent at the moment Approve is pressed", async () => {
    rememberSwap(swap.id, made.asked);
    const get = passkey();
    review();
    render(<SwapView id={swap.id} />);
    const button = await screen.findByRole("button", { name: "Approve swap with passkey" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    nodeSilent();
    await userEvent.click(button);
    await screen.findByText(/network could not be asked directly/);
    expect((screen.getByRole("button", { name: "Approve swap with passkey" }) as HTMLButtonElement).disabled).toBe(true);
    expect(get).not.toHaveBeenCalled();
  });
});
