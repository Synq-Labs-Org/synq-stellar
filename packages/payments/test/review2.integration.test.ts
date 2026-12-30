/** Regressions from the second review of the engine. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signedBytesCipher } from "@sync-stellar/ledger";
import { Refusal } from "@sync-stellar/domain";
import { requireAsset, USDC, XLM } from "@sync-stellar/registry";
import { nothingCanLand, predictedAccountAddress, readReservation, type ReceiptSource } from "../src/index.ts";
import { createAndPay, FACTORY, FEE_TO, KEY_DATA, payment, ROUTER, vaultDeposit } from "./fixtures.ts";
import { harness, type Harness } from "./harness.ts";

let h: Harness;
beforeAll(async () => { h = await harness(); }, 60_000);
afterAll(async () => { await h.db.drop(); });
beforeEach(async () => {
  Object.assign(h.rpc, { now: h.rpc.now + 1000, ledger: h.rpc.ledger + 200, send: "ACCEPT", outcome: "SUCCESS", simulationError: null, sent: [] });
  h.lie(null); h.facts({}); h.events(true); h.account(null); h.wallet(null);
  await h.engine().recover();
});
const absent: ReceiptSource = {
  observe: async () => { throw new Error("FIXTURE"); },
  lookup: async () => ({ asOfLedger: h.rpc.ledger, receipt: null, txHash: null }),
};
const dies = () => {
  let armed = true;
  return h.engine({ checkpoint: (at) => { if (armed && at === "after_persist") { armed = false; throw new Error("FIXTURE died"); } } });
};
const execution = async (id: string) =>
  (await h.db.pool.query<{ state: string; attempts: number }>("SELECT state, attempts FROM executions WHERE action_key = $1", [`payment:${id}`])).rows[0];
const lose = () => ({ cipher: signedBytesCipher("o:" + Buffer.alloc(32, 7).toString("base64")) });

describe("one payment, however it is made", () => {
  it("does not ask for the same money again while a create-and-pay entry can still land", async () => {
    const e = h.engine(); const user = await h.user();
    const account = predictedAccountAddress(FACTORY, KEY_DATA);
    h.facts({ payer: "NEW_ACCOUNT" });
    const first = await h.authorised(e, user, createAndPay());
    h.rpc.outcome = "FAILED";
    expect((await e.submit(user, first.id)).state).toBe("FAILED");
    h.rpc.outcome = "SUCCESS";
    h.facts({ payer: "SYNC_ACCOUNT" });
    const own = h.engine({ accounts: { requireVerified: async () => account } });
    await expect(h.prepared(own, user, payment({ payer: { kind: "CONTRACT_C", address: account } })))
      .rejects.toMatchObject({ code: "PRIOR_ATTEMPT_UNRESOLVED" });
  });
});

describe("a receipt that may have been archived", () => {
  it.each(["signed", "called off"])("%s: absence far past the last ledger closes nothing and frees nothing", async (how) => {
    const e = h.engine(); const user = await h.user();
    const p = how === "signed" ? await h.authorised(e, user) : await h.prepared(e, user);
    if (how !== "signed") await e.cancel(user, p.id);
    h.rpc.now += 800_000; h.rpc.ledger += 160_000;
    const blind = h.engine({ receipts: absent });
    await blind.recover();
    expect(await blind.get(user, p.id)).toMatchObject({ state: "UNKNOWN", reason: "TOO_OLD_TO_CHECK", closed: false });
    await expect(h.prepared(blind, user)).rejects.toMatchObject({ code: "PRIOR_ATTEMPT_UNRESOLVED" });
    // An operator who has looked elsewhere can still end it.
    expect(await blind.resolve(p.id, { outcome: "FAILED", operator: "op", evidence: "history" })).toMatchObject({ state: "FAILED", closed: true });
  });

  // LOCAL_UNIT only: the archived read is simulated by a lookup that throws, as the real one does on a restore preamble.
  it("an archived receipt, which the lookup cannot read, leaves the intent open", async () => {
    const user = await h.user();
    const p = await h.authorised(h.engine(), user);
    h.rpc.now += 800_000; h.rpc.ledger += 160_000;
    const e = h.engine({ receipts: { ...absent, lookup: async () => { throw new Error("FIXTURE archived"); } } });
    await e.recover();
    expect((await e.get(user, p.id)).closed).toBe(false);
  });
});

describe("a payment somebody else sent", () => {
  it("closes its own stored bytes, so no later run sends them", async () => {
    const user = await h.user();
    const dying = dies();
    const p = await h.authorised(dying, user);
    await dying.submit(user, p.id).catch(() => {});
    h.rpc.anyoneSubmits(p.signed);
    const e = h.engine();
    await e.recover();
    expect((await e.get(user, p.id)).state).toBe("CONFIRMED");
    expect(await execution(p.id)).toEqual({ state: "FAILED", attempts: 0 });
    const other = await h.authorised(e, user, payment({ amountAtoms: "123" }));
    await e.submit(user, other.id);
    expect(h.rpc.sent).toHaveLength(1);
    expect(await execution(p.id)).toEqual({ state: "FAILED", attempts: 0 });
  });

  it("stays unsendable and open to checking when its transaction cannot be read yet", async () => {
    const user = await h.user();
    const dying = dies();
    const p = await h.authorised(dying, user);
    await dying.submit(user, p.id).catch(() => {});
    h.rpc.anyoneSubmits(p.signed);
    h.events(false);
    const e = h.engine();
    await e.recover(); await e.recover();
    expect(await e.get(user, p.id)).toMatchObject({ state: "UNKNOWN", reason: "RECORDED_ON_CHAIN" });
    h.events(true);
    await e.recover();
    expect((await e.get(user, p.id)).state).toBe("CONFIRMED");
  });

  it("reads a deposit's shares from the router's receipt", async () => {
    const e = h.engine(); const user = await h.user();
    const p = await h.authorised(e, user, vaultDeposit());
    h.rpc.anyoneSubmits(p.signed);
    await e.recover();
    expect((await e.get(user, p.id)).state).toBe("CONFIRMED");
  });
});

describe("stored bytes, a lost key and relayed payments off", () => {
  it.each(["before", "after"])("%s its time is up: the intent still ends", async (when) => {
    const user = await h.user();
    const dying = dies();
    const p = await h.authorised(dying, user);
    await dying.submit(user, p.id).catch(() => {});
    if (when === "after") { h.rpc.now += 1000; h.rpc.ledger += 200; }
    const e = h.engine({ ...lose(), flags: { engine: true, relayed: false } });
    if (when === "before") await e.submit(user, p.id);
    else await e.recover();
    expect((await e.get(user, p.id)).state).toBe(when === "before" ? "FAILED" : "EXPIRED");
    expect(await readReservation(h.db.pool, p.id)).toMatchObject({ state: "SETTLED", actualStroops: 0n });
    expect(h.rpc.sent).toHaveLength(0);
  });
});

describe("saying that nothing moved", () => {
  it("is allowed only where nothing signed can still land", async () => {
    const e = h.engine(); const user = await h.user();
    const draft = await e.create(user, "key-never-quoted", payment({ amountAtoms: "77" }));
    expect(nothingCanLand(draft)).toBe(true);
    expect(nothingCanLand(await e.cancel(user, draft.id))).toBe(true);
    const p = await h.prepared(e, user);
    expect(nothingCanLand(await e.get(user, p.id))).toBe(false);
    // Cancelled, but an entry was handed out and is still good.
    expect(nothingCanLand(await e.cancel(user, p.id))).toBe(false);
    h.rpc.now += 1000; h.rpc.ledger += 200;
    await e.recover();
    expect(nothingCanLand(await e.get(user, p.id))).toBe(true);
    const uncertain = await h.authorised(e, user, payment({ amountAtoms: "88" }));
    h.rpc.send = "DROP";
    expect(nothingCanLand(await e.submit(user, uncertain.id))).toBe(false);
  });
});

describe("a payee that could not give the money back", () => {
  it.each([
    ["the router", ROUTER, "CONTRACT_C"], ["the account factory", FACTORY, "CONTRACT_C"], ["the fee recipient", FEE_TO, "CLASSIC_G"],
    ["the USDC token", requireAsset(USDC.id).contract, "CONTRACT_C"], ["the XLM token", requireAsset(XLM.id).contract, "CONTRACT_C"],
  ])("refuses %s", async (_name, address, kind) => {
    const user = await h.user();
    await expect(h.prepared(h.engine(), user, payment({ recipient: { kind, address, bindingVersion: 0 } as never })))
      .rejects.toMatchObject({ code: "PAYEE_CANNOT_RETURN" });
  });
});

describe("a payment request that ends", () => {
  let open = true;
  const requests = { assertMayApprove: async () => { if (!open) throw new Refusal("REQUEST_NOT_PAYABLE"); } };
  beforeEach(() => { open = true; });

  it("stops the approval and the send", async () => {
    const e = h.engine({ requests }); const user = await h.user();
    const p = await h.authorised(e, user);
    open = false;
    expect(await e.submit(user, p.id)).toMatchObject({ state: "FAILED", reason: "REQUEST_NOT_PAYABLE" });
    expect(h.rpc.sent).toHaveLength(0);
    await expect(h.prepared(e, await h.user())).rejects.toMatchObject({ code: "REQUEST_NOT_PAYABLE" });
  });

  it("does not stop an uncertain payment from being confirmed when it lands", async () => {
    const e = h.engine({ requests }); const user = await h.user();
    const p = await h.authorised(e, user);
    h.rpc.send = "DROP";
    await e.submit(user, p.id);
    open = false;
    h.rpc.send = "ACCEPT";
    h.rpc.anyoneSubmits(p.signed);
    await e.recover();
    expect((await e.get(user, p.id)).state).toBe("CONFIRMED");
  });

  it("refused over stored bytes, the payment is still followed and confirmed", async () => {
    const user = await h.user();
    let armed = true;
    const dying = h.engine({ requests, checkpoint: (at) => { if (armed && at === "after_persist") { armed = false; throw new Error("FIXTURE died"); } } });
    const p = await h.authorised(dying, user);
    await dying.submit(user, p.id).catch(() => {});
    open = false;
    const e = h.engine({ requests });
    await e.recover();
    expect(await e.get(user, p.id)).toMatchObject({ closed: false, reason: "REQUEST_NOT_PAYABLE" });
    h.rpc.anyoneSubmits(p.signed);
    await e.recover();
    expect((await e.get(user, p.id)).state).toBe("CONFIRMED");
  });
});
