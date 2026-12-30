// @vitest-environment jsdom
/** LOCAL_UNIT. What the browser refuses to sign. Entries come from the server's own encoder; no passkey takes part. */
import type { SwapDto, SwapSigningPayload } from "@sync-stellar/schemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Node } from "../../../packages/payments/src/index.ts";
import { NoAnswer } from "../src/lib/chain-read.ts";
import { checkSwap, setSwapPins, type SwapContext } from "../src/lib/swaps.ts";
import { nodeAt, nodeSilent } from "./ledger-fixture.ts";
import { CONTRACT, FEE_TO, MEMBER, NOW, SWAP_PINS, swapWorld, type Change } from "./swap-fixtures.ts";
import { ROUTER } from "./payment-fixtures.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

beforeEach(() => { setSwapPins(SWAP_PINS); nodeAt(); });
afterEach(() => vi.restoreAllMocks());

interface Spoil { change?: Change; swap?: Partial<SwapDto>; context?: Partial<SwapContext>; payload?: Partial<SwapSigningPayload>; host?: string }
async function check(spoil: Spoil = {}) {
  const made = swapWorld(spoil.change);
  return checkSwap({ ...made.payload, ...spoil.payload }, { swap: { ...made.swap, ...spoil.swap }, asked: made.asked, account: MEMBER, now: NOW, ...spoil.context }, spoil.host ?? "localhost");
}

/** A real contract address that is not any of the pinned ones. */
const other = ROUTER;
const arg = (i: number, value: string): Change => ({ root: (r: Node) => ({ ...r, args: r.args.map((a, n) => (n === i ? { ...a, value } as typeof a : a)) }) });
const sub = (make: (s: Node["sub"]) => Node["sub"]): Change => ({ root: (r: Node) => ({ ...r, sub: make(r.sub) }) });
const to = (i: number, position: number, value: string): Change =>
  sub((s) => s.map((t, n) => (n === i ? { ...t, args: t.args.map((a, k) => (k === position ? { ...a, value } as typeof a : a)) } : t)));

describe("the entry to sign", () => {
  it("is taken when it says exactly what is shown, with the fee in either coin", async () => {
    await expect(check()).resolves.toMatchObject({ passkey: { address: MEMBER } });
    const made = swapWorld({}, { asset: "USDC", atoms: "1500000" });
    await expect(checkSwap(made.payload, { swap: made.swap, asked: made.asked, account: MEMBER, now: NOW }, "localhost")).resolves.toBeTruthy();
  });

  it.each<[string, Spoil]>([
    ["another recipient", { change: arg(1, other) }],
    ["another member", { change: arg(0, other) }],
    ["another reference", { change: arg(2, "cd".repeat(32)) }],
    ["the other direction", { change: arg(3, "0") }],
    ["a larger amount", { change: arg(5, "100000001") }],
    ["a lower minimum", { change: arg(6, "1") }],
    ["a higher maximum", { change: arg(7, "99999999999") }],
    ["a later expiry", { change: arg(8, "99999999999") }],
    ["the fee in the other coin", { change: arg(9, "0") }],
    ["a larger fee", { change: arg(10, "9000000") }],
    ["a larger transfer in", { change: to(0, 2, "200000000") }],
    ["the input sent elsewhere", { change: to(0, 1, other) }],
    ["the fee sent elsewhere", { change: to(1, 1, other) }],
    ["a third transfer", { change: sub((s) => [...s, s[0]!]) }],
    ["no fee transfer", { change: sub((s) => s.slice(0, 1)) }],
    ["another function", { change: { root: (r) => ({ ...r, fn: "sweep" }) } }],
    ["another contract called", { change: { root: (r) => ({ ...r, contract: other }) } }],
    ["another account's entry", { change: { address: other } }],
    ["a longer-lived signature", { change: { expiry: 999_999 } }],
  ])("is refused with %s", async (_name, spoil) => {
    await expect(check(spoil)).rejects.toThrow("PAYMENT_MISMATCH");
  });
});

describe("what is on screen", () => {
  it.each<[string, Spoil]>([
    ["a swap this tab did not start", { context: { asked: null } }],
    ["another amount than typed", { swap: { amountAtoms: "200000000" } }],
    ["a fee above the limit", { swap: { fee: { asset: "XLM", atoms: "30000000" } } }],
    ["another pool", { swap: { pool: other } }],
    ["another contract", { swap: { contract: other } }],
    ["another fee recipient", { swap: { feeRecipient: MEMBER } }],
    ["another account", { swap: { account: other } }],
    ["a minimum below the movement chosen", { swap: { minOutputAtoms: "11000000" } }],
    ["a minimum far below a source", { swap: { price: { quoted: { num: "11350000", den: "100000000" }, reflector: { num: "13", den: "100" }, chainlink: { num: "114", den: "1000" } } } }],
    ["a quote that ran out", { context: { now: NOW + 200_000 } }],
    ["an approval outliving the quote", { swap: { expiresAt: new Date(NOW + 60_000).toISOString() } }],
    ["another site", { host: "evil.example" }],
    ["another network", { payload: { networkPassphrase: "Public Global Stellar Network ; September 2015" } }],
    ["a request for another swap", { payload: { swapId: "cd".repeat(32) } }],
  ])("is refused with %s", async (_name, spoil) => {
    await expect(check(spoil)).rejects.toThrow("PAYMENT_MISMATCH");
  });

  it("is refused while no swap contract is pinned", async () => {
    setSwapPins(null);
    await expect(check()).rejects.toThrow("signs nothing");
  });

  it("pins are not taken from the server", async () => {
    setSwapPins({ contract: other, feeRecipient: FEE_TO });
    await expect(check()).rejects.toThrow("not this app's swap contract");
    expect(CONTRACT).not.toBe(other);
  });

  it("refuses when the node shows the swap signature stays valid too long, is expired, or gives no answer", async () => {
    const made = swapWorld();
    nodeAt(made.payload.expiresLedger - 37);
    await expect(check()).rejects.toThrow("PAYMENT_MISMATCH");
    nodeAt(made.payload.expiresLedger + 1);
    await expect(check()).rejects.toThrow("PAYMENT_MISMATCH");
    nodeSilent();
    await expect(check()).rejects.toBeInstanceOf(NoAnswer);
  });
});
