/** What an independent review found, each as the behaviour that must hold. LOCAL_UNIT on the fixture ledger. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { xdr } from "@stellar/stellar-sdk";
import { credentialsOf } from "@sync-stellar/chain-stellar";
import { signedBytesCipher } from "@sync-stellar/ledger";
import { availableBudget, checkAuthorisation, readReservation, type IntentView } from "../src/index.ts";
import { contractAt, fixtureRouter, hex, intent, NETWORK_ID, payment, vaultDeposit } from "./fixtures.ts";
import { harness, type Harness } from "./harness.ts";

let h: Harness;
beforeAll(async () => { h = await harness(); }, 60_000);
afterAll(async () => { await h.db.drop(); });
beforeEach(async () => {
  Object.assign(h.rpc, { now: h.rpc.now + 1000, ledger: h.rpc.ledger + 200, send: "ACCEPT", outcome: "SUCCESS", simulationError: null, sent: [] });
  h.lie(null); h.facts({}); h.events(true); h.account(null); h.wallet(null);
  await h.engine().recover();
});

const code = (c: string) => expect.objectContaining({ code: c });
const unresolved = code("PRIOR_ATTEMPT_UNRESOLVED");
const expiryOf = (x: string) => credentialsOf(xdr.SorobanAuthorizationEntry.fromXdr(x, "base64"))!.signatureExpirationLedger;
/** Time passes and the ledger passes the entry's last one. */
const pass = (ledgers = 100) => { h.rpc.now += ledgers * 5; h.rpc.ledger += ledgers; };

describe("one live signature for one payment", () => {
  it.each(["failed", "cancelled", "asked-then-expired", "signed-then-expired", "nearly expired"])(
    "%s: nothing more is asked while the ledger still permits the earlier entry", async (how) => {
      const e = h.engine(); const user = await h.user();
      const p = how === "failed" || how === "signed-then-expired" ? await h.authorised(e, user) : await h.prepared(e, user);
      if (how === "failed") { h.rpc.outcome = "FAILED"; expect((await e.submit(user, p.id)).state).toBe("FAILED"); h.rpc.outcome = "SUCCESS"; }
      else if (how === "cancelled") await e.cancel(user, p.id);
      // Ledgers slower than five seconds: the quote's time is over and the entry's last ledger is not.
      if (how !== "failed") { h.rpc.now += how === "nearly expired" ? 106 : 121; h.rpc.ledger += 20; }
      if (how !== "failed" && how !== "cancelled") expect((await e.expire(p.id)).state).toBe("EXPIRED");
      expect(expiryOf(p.signed[0]!)).toBeGreaterThan(h.rpc.ledger);
      await expect(h.prepared(e, user)).rejects.toEqual(unresolved);
      h.rpc.ledger = expiryOf(p.signed[0]!);
      await expect(h.prepared(e, user), "its last ledger").rejects.toEqual(unresolved);
      pass(1);
      expect((await h.authorised(e, user)).id).not.toBe(p.id);
      expect(h.rpc.anyoneSubmits(p.signed).status).toBe("FAILED");
    });

  it.each(["failed", "cancelled", "expired"])("%s and then sent by somebody else: the ledger wins and the person sees it", async (how) => {
    const e = h.engine(); const user = await h.user();
    const p = how === "failed" ? await h.authorised(e, user) : await h.prepared(e, user);
    if (how === "failed") { h.rpc.outcome = "FAILED"; await e.submit(user, p.id); h.rpc.outcome = "SUCCESS"; }
    else if (how === "cancelled") await e.cancel(user, p.id);
    else { h.rpc.now += 121; await e.expire(p.id); }
    expect(h.rpc.anyoneSubmits(p.signed).status).toBe("SUCCESS");
    await e.recover();
    expect((await e.get(user, p.id)).state).toBe("CONFIRMED");
    // Paying the same again is a second payment: possible, once the first has been seen.
    expect((await h.authorised(e, user)).id).not.toBe(p.id);
  });

  it("is told that the earlier one was paid when asking for the same payment again finds it", async () => {
    const e = h.engine(); const user = await h.user();
    const p = await h.prepared(e, user);
    await e.cancel(user, p.id);
    h.rpc.anyoneSubmits(p.signed);
    await expect(h.prepared(e, user)).rejects.toMatchObject({ code: "EARLIER_ATTEMPT_PAID", detail: { intentId: p.id } });
    expect((await e.get(user, p.id)).state).toBe("CONFIRMED");
  });

  it("asks nothing when the ledger cannot be read", async () => {
    const e = h.engine(); const user = await h.user();
    const p = await h.prepared(e, user);
    await e.cancel(user, p.id);
    pass();
    const blind = h.engine({ receipts: { observe: async () => { throw new Error("FIXTURE"); }, lookup: async () => { throw new Error("FIXTURE node down"); } } as never });
    await expect(h.prepared(blind, user)).rejects.toEqual(unresolved);
    await expect(h.prepared(e, user)).resolves.toBeDefined();
  });
});

describe("a signed intent that can still be ended", () => {
  const lost = () => signedBytesCipher("other:" + Buffer.alloc(32, 9).toString("base64"));
  it.each(["router changed", "router unset", "key lost"])("when the %s, with nothing sent and nothing kept", async (how) => {
    const e = h.engine(); const user = await h.user();
    const before = await availableBudget(h.db.pool, NETWORK_ID);
    const p = await h.authorised(e, user);
    const next = h.engine(how === "router changed" ? { router: { ...fixtureRouter, contract: contractAt("router two") } }
      : how === "router unset" ? { router: null } : { cipher: how === "key lost" ? null : lost() });
    pass();
    await next.recover();
    expect((await next.get(user, p.id)).state).toBe("EXPIRED");
    expect(await readReservation(h.db.pool, p.id)).toMatchObject({ state: "SETTLED", actualStroops: 0n });
    expect(await availableBudget(h.db.pool, NETWORK_ID)).toBe(before);
    expect(h.rpc.sent).toEqual([]);
    await expect(h.prepared(e, user)).resolves.toBeDefined();
  });

  it("when the key is lost after the send: ended by the ledger, and the whole hold is counted as spent", async () => {
    const e = h.engine(); const user = await h.user();
    const p = await h.authorised(e, user);
    h.rpc.send = "DROP"; await e.submit(user, p.id);
    const blind = h.engine({ cipher: null });
    await blind.recover();
    expect((await e.get(user, p.id)).state).toBe("UNKNOWN");
    pass();
    await blind.recover();
    expect((await e.get(user, p.id)).state).toBe("EXPIRED");
    expect(await readReservation(h.db.pool, p.id)).toMatchObject({ state: "SETTLED", actualStroops: 120_000n });
    // Close the lane again for the other tests.
    await h.engine().recover();
  });
});

describe("unknown has a way out", () => {
  const resolve = (e: ReturnType<Harness["engine"]>, id: string, outcome: "CONFIRMED" | "FAILED") =>
    e.resolve(id, { outcome, operator: "operator-fixture", evidence: "explorer record, fixture" });

  it("confirms from the recorded transaction's effects when somebody else sent it", async () => {
    const e = h.engine(); const user = await h.user();
    const p = await h.authorised(e, user);
    h.rpc.anyoneSubmits(p.signed);
    expect((await e.submit(user, p.id)).state).toBe("CONFIRMED");
    expect(h.rpc.sent).toEqual([]);
    expect(await readReservation(h.db.pool, p.id)).toMatchObject({ state: "SETTLED", actualStroops: 0n });
  });

  it("is resolved by an operator from the router's receipt when the history that names the transaction is gone", async () => {
    const e = h.engine(); const user = await h.user();
    const p = await h.authorised(e, user);
    h.rpc.anyoneSubmits(p.signed);
    h.events(false);
    await e.recover();
    expect((await e.get(user, p.id))).toMatchObject({ state: "UNKNOWN", reason: "RECORDED_ON_CHAIN" });
    await expect(resolve(e, p.id, "FAILED")).rejects.toEqual(code("RESOLUTION_NOT_PROVEN"));
    expect((await resolve(e, p.id, "CONFIRMED")).state).toBe("CONFIRMED");
    expect(h.rpc.sent).toEqual([]);
    const { rows } = await h.db.pool.query("SELECT operator, outcome FROM payment_resolutions WHERE intent_id = $1", [p.id]);
    expect(rows).toEqual([{ operator: "operator-fixture", outcome: "CONFIRMED" }]);
    const receipt = await h.db.pool.query("SELECT proof, tx_hash FROM payment_receipts WHERE intent_id = $1", [p.id]);
    expect(receipt.rows).toEqual([{ proof: "ROUTER_RECEIPT", tx_hash: null }]);
    await expect(h.db.pool.query("DELETE FROM payment_resolutions")).rejects.toThrow();
  });

  it("is never resolved as success without the ledger, nor as failure while the entry could land", async () => {
    const e = h.engine(); const user = await h.user();
    const p = await h.authorised(e, user);
    h.rpc.send = "DROP"; await e.submit(user, p.id);
    await expect(resolve(e, p.id, "CONFIRMED")).rejects.toEqual(code("RESOLUTION_NOT_PROVEN"));
    await expect(resolve(e, p.id, "FAILED")).rejects.toEqual(code("RESOLUTION_NOT_PROVEN"));
    expect((await e.get(user, p.id)).state).toBe("UNKNOWN");
  });

  it("ends a dropped send first looked at after a history gap, from the router holding no receipt", async () => {
    const e = h.engine(); const user = await h.user();
    const p = await h.authorised(e, user);
    h.rpc.send = "DROP"; await e.submit(user, p.id);
    const oldest = h.rpc.oldestCloseTime;
    // Within the receipt's lifetime, past which absence proves nothing (review2).
    h.rpc.now += 800_000; h.rpc.ledger += 90_000; h.rpc.oldestCloseTime = h.rpc.now - 600_000;
    await e.recover();
    expect((await e.get(user, p.id)).state).toBe("EXPIRED");
    expect(await readReservation(h.db.pool, p.id)).toMatchObject({ state: "SETTLED", actualStroops: 120_000n });
    h.rpc.oldestCloseTime = oldest;
    await e.recover();
  });

  it("keeps mismatching effects unknown until an operator looks", async () => {
    const e = h.engine(); const user = await h.user();
    const p = await h.authorised(e, user);
    h.lie((r) => ({ ...r, transfers: [] }));
    expect(await e.submit(user, p.id)).toMatchObject({ state: "UNKNOWN", reason: "EFFECT_MISMATCH" });
    pass();
    await e.recover();
    expect((await e.get(user, p.id)).state).toBe("UNKNOWN");
    await expect(resolve(e, p.id, "FAILED")).rejects.toEqual(code("RESOLUTION_NOT_PROVEN"));
    expect((await resolve(e, p.id, "CONFIRMED")).state).toBe("CONFIRMED");
  });
});

describe("checked again", () => {
  it("does not send to a receiving address that changed after signing", async () => {
    const e = h.engine(); const user = await h.user();
    const p = await h.authorised(e, user);
    h.facts({ recipient: { bindingVersion: 2, canReceive: false } });
    expect((await e.submit(user, p.id)).state).toBe("FAILED");
    expect(h.rpc.sent).toEqual([]);
  });

  it.each(["account", "wallet"])("stops a payment whose %s check fails, before asking and before sending", async (which) => {
    const e = h.engine(); const user = await h.user();
    const terms = which === "wallet" ? payment({ payer: { kind: "CLASSIC_G", address: (await import("./fixtures.ts")).WALLET } }) : payment();
    if (which === "wallet") h.facts({ payer: "LINKED_WALLET" });
    const refusal = which === "account" ? "ACCOUNT_NOT_VERIFIED" : "RESOURCE_NOT_FOUND";
    const fail = which === "account" ? h.account : h.wallet;
    const signed = await h.authorised(e, user, terms);
    fail(refusal);
    expect((await e.submit(user, signed.id))).toMatchObject({ state: "FAILED", reason: refusal });
    expect(h.rpc.sent).toEqual([]);
    await expect(h.prepared(e, user, payment({ ...terms, amountAtoms: "77" }))).rejects.toEqual(code(refusal));
  });

  it("leaves a payment waiting when the check cannot be made", async () => {
    const e = h.engine(); const user = await h.user();
    const p = await h.authorised(e, user);
    h.account("READ_UNAVAILABLE");
    await expect(e.submit(user, p.id)).rejects.toThrow();
    expect((await e.get(user, p.id)).state).toBe("SIGNED");
    h.account(null);
    expect((await e.submit(user, p.id)).state).toBe("CONFIRMED");
  });

  it("counts a failed simulation against the person's operations", async () => {
    const e = h.engine({ budgets: { perPerson: { maxStroops: 10n ** 9n, maxOperations: 1 }, perRoute: { maxStroops: 10n ** 10n, maxOperations: 1000 }, perDay: { maxStroops: 10n ** 10n, maxOperations: 1000 } } });
    const user = await h.user();
    const p = await h.authorised(e, user);
    h.rpc.simulationError = "HostError: Error(Auth, InvalidAction)";
    expect((await e.submit(user, p.id)).state).toBe("FAILED");
    h.rpc.simulationError = null;
    await expect(h.prepared(e, user, payment({ amountAtoms: "101" }))).rejects.toMatchObject({ code: expect.stringMatching(/QUOTA|LIMIT|SPONSOR/) });
  });

  it("refuses call arguments in other positions or under other names", () => {
    const i = intent();
    const d = fixtureRouter.describe(i);
    const [payer, token, to, amount, fee] = d.call.args;
    const rewritten = (args: typeof d.call.args) => {
      const call = { ...d.call, args };
      return { call, entries: [{ signer: d.entries[0]!.signer, root: { ...call, sub: d.entries[0]!.root.sub } }] };
    };
    expect(() => checkAuthorisation(i, rewritten([to!, token!, payer!, amount!, fee!]), fixtureRouter)).toThrow("AUTHORISATION_INVALID");
    const { fields } = fee as Extract<typeof fee, { type: "struct" }>;
    const renamed = { type: "struct" as const, fields: { token: fields.token!, fee: fields.amount!, expires_ledger: fields.expires_ledger!, id: fields.id! } };
    expect(() => checkAuthorisation(i, rewritten([payer!, token!, to!, amount!, renamed]), fixtureRouter)).toThrow("AUTHORISATION_INVALID");
  });

  it.each([["group", { groupId: "99999999-9999-4999-8999-999999999999" }], ["mandate", { mandateHash: hex("other terms") }]])(
    "asks for no deposit naming another %s than the vault's", async (_n, change) => {
      const e = h.engine(); const user = await h.user();
      const t = vaultDeposit() as unknown as { deposit: Record<string, unknown> };
      await expect(h.prepared(e, user, { ...t, deposit: { ...t.deposit, ...change } } as never)).rejects.toEqual(code("NO_ROUTE"));
    });

  it("shows for approval only what is signed, and says what is not", async () => {
    const e = h.engine(); const user = await h.user();
    const p = await h.prepared(e, user, vaultDeposit());
    const shown = p.request.shown;
    expect(shown.signed).toMatchObject({ action: "deposit", member: p.request.intent.terms.payer.address, amountAtoms: "50000000", intentId: p.id, feeAtoms: "30000", minSharesAtoms: "40000000" });
    expect(Object.keys(shown.signed)).not.toContain("groupId");
    expect(shown.notSigned).toMatchObject({ groupId: "11111111-1111-4111-8111-111111111111" });
  });

  it("does not attribute another member's payment from the same wallet", async () => {
    const e = h.engine(); const [a, b] = [await h.user(), await h.user()];
    h.facts({ payer: "LINKED_WALLET" });
    const terms = payment({ payer: { kind: "CLASSIC_G", address: (await import("./fixtures.ts")).WALLET } });
    const first = await h.prepared(e, a, terms);
    const second = await h.prepared(e, b, terms);
    h.rpc.anyoneSubmits(first.signed);
    await e.recover();
    expect((await e.get(a, first.id)).state).toBe("CONFIRMED");
    expect(((await e.get(b, second.id)) as IntentView).state).toBe("AWAITING_SIGNATURE");
  });
});
