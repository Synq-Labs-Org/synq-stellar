/** Waking old data: what is offered, and that nothing is paid twice or above what was shown. */
import { describe, expect, it, vi } from "vitest";
import { ApiFailure } from "../src/lib/api.ts";
import { offerWake, payWake, type Offer, type WakeDeps } from "../src/lib/wake-flow.ts";

vi.mock("../src/lib/wake.ts", () => ({
  checkWakePayment: async () => ({ challenge: new Uint8Array(32) }),
  readWakeRestore: () => 175_064n,
}));

const quote = { needed: true, aboutStroops: "65928", accountStroops: "715928", maxStroops: "15000000", keys: ["k"], wallet: null as string | null, passkey: true, pending: null as string | null, accountStroopsHeld: "150000" };
const payment = (atoms: string, expiresAt = new Date(Date.now() + 60_000).toISOString()) => ({ operationId: "p", payStroops: atoms, payAsset: "XLM", payAtoms: atoms, rpId: "localhost", credentialId: "c", expiresAt });

function deps(replies: Record<string, unknown>) {
  const calls: string[] = [];
  const api = async (name: string) => {
    calls.push(name);
    const reply = replies[name];
    if (reply instanceof Error) throw reply;
    return reply;
  };
  const sign = vi.fn(async () => ({}));
  const wallet = async () => ({ connect: async () => ({ address: "GW", networkPassphrase: "Test SDF Network ; September 2015" }), signTransaction: async () => "signed" });
  return { deps: { api, sign, wallet } as unknown as WakeDeps, calls, sign };
}
const base = { wakeQuote: quote, account: { smartAccount: "CME" }, wakePayment: payment("715928"), submitWakePayment: { status: "AWAKE" } };
const ready = async (d: WakeDeps): Promise<Offer> => {
  const state = await offerWake("op", d);
  if (state.at !== "ready") throw new Error(state.at);
  return state.offer;
};
const refused = (code: string) => new ApiFailure(code, 409);

describe("what is offered", () => {
  it("asks nothing when the data is already awake", async () => {
    const { deps: d, calls } = deps({ wakeQuote: { ...quote, needed: false } });
    expect(await offerWake("op", d)).toEqual({ at: "awake" });
    expect(calls).toEqual(["wakeQuote"]);
  });

  it("asks nothing while an earlier try may still land", async () => {
    const { deps: d, calls } = deps({ wakeQuote: { ...quote, pending: "ab" } });
    expect(await offerWake("op", d)).toEqual({ at: "uncertain" });
    expect(calls).toEqual(["wakeQuote"]);
  });

  it("says how much is missing, and offers a linked wallet where there is one", async () => {
    const short = { ...base, wakePayment: refused("NOT_ENOUGH_FUNDS") };
    expect(await offerWake("op", deps(short).deps)).toEqual({ at: "short", missing: "565928" });
    const wallet = await offerWake("op", deps({ ...short, wakeQuote: { ...quote, wallet: "GW" }, wakeWallet: { transaction: "t" } }).deps);
    expect(wallet).toMatchObject({ at: "ready", offer: { from: "wallet", atoms: "175064" } });
  });
});

describe("paying", () => {
  it("signs what was shown and sends it once", async () => {
    const { deps: d, calls, sign } = deps(base);
    expect(await payWake("op", await ready(d), d)).toEqual({ at: "done" });
    expect([sign.mock.calls.length, calls.filter((c) => c === "submitWakePayment").length]).toEqual([1, 1]);
  });

  it("asks again, saying it rose, when an offer ran out and the next is higher", async () => {
    const first = deps({ ...base, wakePayment: payment("715928", new Date(0).toISOString()) });
    const offer = await ready(first.deps);
    const later = deps({ ...base, wakePayment: payment("800000") });
    expect(await payWake("op", offer, later.deps)).toMatchObject({ at: "ready", rose: true, offer: { atoms: "800000" } });
    expect([later.sign.mock.calls.length, later.calls.includes("submitWakePayment")]).toEqual([0, false]);
  });

  it("asks again when the network came to want more than was signed for", async () => {
    let asked = 0;
    const { deps: d } = deps({ ...base, submitWakePayment: refused("FEE_CEILING_EXCEEDED") });
    const offer = await ready(d);
    const api = d.api;
    const dearer = { ...d, api: (async (name: string, options: never) => name === "wakePayment" && ++asked ? payment("900000") : api(name as never, options)) as never };
    expect(await payWake("op", offer, dearer)).toMatchObject({ at: "ready", rose: true, offer: { atoms: "900000" } });
  });

  it.each([new ApiFailure("NETWORK"), new ApiFailure("INTERNAL", 500), refused("WAKE_PENDING")])("says it does not know after a lost answer (%s), and offers no second payment", async (error) => {
    const { deps: d } = deps({ ...base, submitWakePayment: error });
    expect(await payWake("op", await ready(d), d)).toEqual({ at: "uncertain" });
  });

  it("tells a payment still unanswered from one the network did not take", async () => {
    const answered = async (status: string) => { const { deps: d } = deps({ ...base, submitWakePayment: { status } }); return (await payWake("op", await ready(d), d)).at; };
    expect([await answered("PENDING"), await answered("FAILED")]).toEqual(["uncertain", "failed"]);
  });

  it("keeps the offer, having sent nothing, when the passkey is not used", async () => {
    const { deps: d, calls } = deps(base);
    const offer = await ready(d);
    const closed = { ...d, sign: (async () => { throw Object.assign(new Error("no"), { name: "NotAllowedError" }); }) as never };
    expect(await payWake("op", offer, closed)).toMatchObject({ at: "ready", offer });
    expect(calls).not.toContain("submitWakePayment");
  });
});
