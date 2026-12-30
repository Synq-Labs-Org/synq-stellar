import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signedBytesCipher } from "../../ledger/src/index.ts";
import { createDatabase } from "../../requests/test/fixtures.ts";
import {
  encodeDescriptor, GUEST_SECONDS, HOLD_SECONDS, INVOICE_ERRORS, INVOICE_ROUTES, invoicePaymentId, MAX_REPRICES, payInvoiceResponseSchema, referenceText, termsText } from "../src/index.ts";
import {
  assertionFor, CHOICES, code, colleague, confirmReceiving, confirmRoles, G, hex, issued, NETWORK, person, service, sha256, TEST_SESSION_HASH, token43, USDC, XLM,
} from "./fixtures.ts";

let db: Awaited<ReturnType<typeof createDatabase>>;
beforeAll(async () => { db = await createDatabase(); }, 120_000);
afterAll(async () => { await db.drop(); }, 120_000);

const setup = async (over: Parameters<typeof issued>[2] = {}) => {
  const s = service(db.pool);
  return { ...s, ...(await issued(db.pool, s, over)) };
};
/** What a database writer could do with the guard triggers switched off. */
const forge = async (sql: string, values: unknown[]) => {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN; SET LOCAL session_replication_role = replica");
    await client.query(sql, values);
    await client.query("COMMIT");
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
};
const payments = async (t: Awaited<ReturnType<typeof setup>>) => (await t.invoices.get(t.owner, t.id)).payments;
const status = async (t: Awaited<ReturnType<typeof setup>>) => (await t.invoices.get(t.owner, t.id)).status;

describe("flags and drafting", () => {
  it("refuses everything new while off, and guest checkout on its own flag", async () => {
    const t = await setup();
    const off = service(db.pool, { invoicesOn: false, guestsOn: false });
    const user = await person(db.pool);
    expect(await code(off.invoices.businesses.create(user, randomUUID(), { name: "x" }))).toBe("INVOICES_DISABLED");
    expect(await code(off.invoices.create(t.owner, t.businessId, randomUUID(), { title: "a", assetId: XLM.id, amountAtoms: "1" }))).toBe("INVOICES_DISABLED");
    expect(await code(off.invoices.createLink(t.owner, t.id))).toBe("INVOICES_DISABLED");
    expect(await code(off.invoices.pay(user, t.token, CHOICES))).toBe("INVOICES_DISABLED");
    expect(await code(off.invoices.guestPay(t.token, { from: G("g"), attemptKey: token43() }, "c"))).toBe("CHECKOUT_DISABLED");
    expect(await code(off.invoices.checkout(t.token))).toBe("CHECKOUT_DISABLED");
    expect(await code(off.invoices.get(t.owner, t.id))).toBe("OK");
    expect(await code(off.invoices.void(t.owner, t.id))).toBe("OK");
    const members = service(db.pool, { guestsOn: false });
    const u = await issued(db.pool, members);
    expect(await code(members.invoices.guestPay(u.token, { from: G("g"), attemptKey: token43() }, "c"))).toBe("CHECKOUT_DISABLED");
    expect((await members.invoices.checkout(u.token)).guestCheckout).toBe(false);
  });

  it("takes exact amounts, costs no transaction and lets somebody with no wallet draft", async () => {
    const s = service(db.pool);
    const user = await person(db.pool);
    s.moved.set(user, null);
    const business = await s.invoices.businesses.create(user, "business-key-1", { name: "No wallet yet" });
    expect((await s.invoices.businesses.create(user, "business-key-1", { name: "No wallet yet" })).id).toBe(business.id);
    expect(await code(s.invoices.businesses.create(user, "business-key-1", { name: "Other" }))).toBe("IDEMPOTENCY_CONFLICT");
    const ask = (over: object) => code(s.invoices.create(user, business.id, randomUUID(), { title: "t", assetId: XLM.id, amountAtoms: "1", ...over }));
    expect(await ask({ amountAtoms: "0" })).toBe("ZERO_AMOUNT");
    for (const amountAtoms of ["1.5", "01", "-1", "1e3", "", " 1"]) expect(await ask({ amountAtoms })).not.toBe("OK");
    expect(await ask({ assetId: "XLM" })).toBe("ASSET_UNKNOWN");
    expect(await ask({ title: "pay\u202eme" })).toBe("REQUEST_INVALID");
    expect(await ask({ expiresInSeconds: 10 })).toBe("REQUEST_INVALID");
    const draft = await s.invoices.create(user, business.id, "draft-key-01", { title: "t", assetId: USDC.id, amountAtoms: "5" });
    expect(await code(s.invoices.create(user, business.id, "draft-key-01", { title: "t", assetId: USDC.id, amountAtoms: "6" }))).toBe("IDEMPOTENCY_CONFLICT");
    expect(await code(s.invoices.create(user, business.id, `revision.${draft.id}`, { title: "t", assetId: USDC.id, amountAtoms: "5" }))).toBe("IDEMPOTENCY_KEY_INVALID");
    expect(await code(s.invoices.businesses.setReceiving(user, TEST_SESSION_HASH(user), business.id))).toBe("RECIPIENT_NOT_ACTIVATED");
    expect(await code(s.invoices.prepareIssue(user, draft.id))).toBe("RECIPIENT_NOT_ACTIVATED");
    expect(await code(s.invoices.createLink(user, draft.id))).toBe("INVOICE_STATE");
    expect(s.engine.intents.size).toBe(0);
    expect(s.chain.built).toEqual([]);
  });
});

describe("the signed descriptor", () => {
  it("can be recomputed from what is published", async () => {
    const t = await setup();
    const seen = await t.invoices.checkout(t.token);
    expect(sha256(encodeDescriptor(seen.descriptor))).toBe(seen.descriptorHash);
    expect(sha256(termsText(seen.descriptor.salt, seen.title, seen.details))).toBe(seen.descriptor.termsHash);
    expect(sha256(referenceText(seen.descriptorHash))).toBe(seen.reference);
    expect(Object.keys(seen)).not.toContain("payments");
  });

  it("is not issued on another digest, another person's passkey, a changed address or a stale payload", async () => {
    const s = service(db.pool);
    const t = await issued(db.pool, s);
    const draft = await s.invoices.create(t.owner, t.businessId, randomUUID(), { title: "two", assetId: XLM.id, amountAtoms: "7" });
    const first = await s.invoices.prepareIssue(t.owner, draft.id);
    const second = await s.invoices.prepareIssue(t.owner, draft.id);
    const issue = (digest: string, by = t.owner) => code(s.invoices.issue(t.owner, draft.id, { digest, assertion: assertionFor(by, digest) }));
    expect(await issue(first.digest)).toBe("INVOICE_CHANGED");
    expect(await issue(hex())).toBe("INVOICE_CHANGED");
    expect(await issue(second.digest, await person(db.pool))).toBe("ISSUE_PROOF_REFUSED");
    s.moved.set(t.owner, { kind: "CONTRACT_C", address: `C${"B".repeat(55)}`, bindingVersion: 2 });
    await s.invoices.businesses.setReceiving(t.owner, await confirmReceiving(db.pool, t.owner, t.businessId, "CONTRACT_C", `C${"B".repeat(55)}`), t.businessId);
    expect(await issue(second.digest)).toBe("INVOICE_CHANGED");
    const third = await s.invoices.prepareIssue(t.owner, draft.id);
    s.advance(601);
    expect(await issue(third.digest)).toBe("INVOICE_CHANGED");
    const fourth = await s.invoices.prepareIssue(t.owner, draft.id);
    expect(await issue(fourth.digest)).toBe("OK");
    expect(await issue(fourth.digest)).toBe("OK");
  });

  it("refuses any later change, in the database and on reading", async () => {
    for (const [column, value] of [["atoms", "1"], ["asset_id", USDC.id], ["network_id", "b".repeat(64)], ["recipient_address", `C${"D".repeat(55)}`],
      ["expires_at", "2030-01-01T00:00:00Z"], ["title", "Order 2"]] as const) {
      const t = await setup();
      // Text is stored sealed, so a changed title is one sealed properly for this very place.
      const stored = column === "title" ? signedBytesCipher()!.seal(value, `invoice:${t.businessId}:${t.id}`, "title") : value;
      await expect(db.pool.query(`UPDATE invoices SET ${column} = $2 WHERE id = $1`, [t.id, stored])).rejects.toThrow(/immutable/);
      await forge(`UPDATE invoices SET ${column} = $2 WHERE id = $1`, [t.id, stored]);
      const expected = column === "network_id" ? "RESOURCE_NOT_FOUND" : "INVOICE_TAMPERED";
      expect([column, await code(t.invoices.checkout(t.token))]).toEqual([column, expected]);
      expect(await code(t.invoices.pay(await person(db.pool), t.token, CHOICES))).toBe(expected);
      expect(await code(t.invoices.guestPay(t.token, { from: G("g"), attemptKey: token43() }, "c"))).toBe(expected);
    }
    // Rewriting the signed bytes and every column with them still leaves the signature over another hash.
    const t = await setup();
    const text = encodeDescriptor({ ...t.invoice.descriptor!, amountAtoms: "1" });
    await forge("UPDATE invoices SET descriptor = $2, descriptor_hash = $3, reference = $4, atoms = 1 WHERE id = $1",
      [t.id, text, sha256(text), sha256(referenceText(sha256(text)))]);
    expect(await code(t.invoices.checkout(t.token))).toBe("INVOICE_TAMPERED");
  });
});

describe("a member paying", () => {
  it("is paid only on the confirmed result, never on submission", async () => {
    const t = await setup();
    const payer = await person(db.pool);
    const { intentId } = await t.invoices.pay(payer, t.token, CHOICES);
    expect((await t.invoices.pay(payer, t.token, CHOICES)).intentId).toBe(intentId);
    expect(t.engine.intents.get(intentId)!.terms).toEqual({
      networkId: NETWORK, recipient: t.invoice.descriptor!.recipient, assetId: XLM.id, amountAtoms: "10000000", reference: t.reference,
    });
    await t.invoices.assertMayApprove(payer, intentId, t.reference);
    for (const state of ["AWAITING_SIGNATURE", "SIGNED", "SUBMITTED", "UNKNOWN", "FAILED"] as const) {
      t.engine.set(intentId, state);
      await t.invoices.refresh(t.owner, t.id);
      expect([state, await status(t)]).toEqual([state, "PAYMENT_PENDING"]);
      expect(await code(t.invoices.pay(await person(db.pool), t.token, CHOICES))).toBe("INVOICE_PAYING");
      expect(await code(t.invoices.guestPay(t.token, { from: G("g"), attemptKey: token43() }, "c"))).toBe("INVOICE_PAYING");
    }
    t.engine.confirm(intentId);
    await t.invoices.sweep();
    expect(await status(t)).toBe("PAID");
    expect(await payments(t)).toMatchObject([{ settles: true, exception: null, amountAtoms: "10000000" }]);
    expect(await code(t.invoices.pay(await person(db.pool), t.token, CHOICES))).toBe("INVOICE_NOT_PAYABLE");
    expect(await code(t.invoices.void(t.owner, t.id))).toBe("INVOICE_STATE");
    expect(await code(t.invoices.revise(t.owner, t.id, { title: "x", assetId: XLM.id, amountAtoms: "1" }))).toBe("INVOICE_STATE");
  });

  it("lets one of many racing payers hold the invoice, by constraint too", async () => {
    const t = await setup();
    const payers = await Promise.all(Array.from({ length: 8 }, () => person(db.pool)));
    const results = await Promise.all(payers.map((p) => code(t.invoices.pay(p, t.token, CHOICES))));
    expect(results.filter((r) => r === "OK")).toHaveLength(1);
    expect(new Set(results)).toEqual(new Set(["OK", "INVOICE_PAYING"]));
    await expect(db.pool.query(
      `INSERT INTO invoice_attempts (invoice_id, attempt, kind, payer, fixed, choices, link_id, caller_hash)
       VALUES ($1, 99, 'MEMBER', $2, '{}', '{}', $3, $4)`, [t.id, payers[0], t.linkId, hex()])).rejects.toThrow(/invoice_attempts_live/);
  });

  it("lets an unsigned hold go after a while, and one handed out to sign only when closed", async () => {
    const t = await setup();
    const [first, second] = [await person(db.pool), await person(db.pool)];
    const held = (await t.invoices.pay(first, t.token, CHOICES)).intentId;
    t.advance(121);
    const next = (await t.invoices.pay(second, t.token, CHOICES)).intentId;
    expect(t.engine.intents.get(held)!.status.state).toBe("CANCELLED");
    t.engine.set(next, "AWAITING_SIGNATURE");
    t.advance(121);
    expect(await code(t.invoices.pay(first, t.token, CHOICES))).toBe("INVOICE_PAYING");
    t.engine.set(next, "EXPIRED", true);
    expect(await code(t.invoices.pay(first, t.token, CHOICES))).toBe("OK");
    expect(await code(t.invoices.assertMayApprove(second, next, t.reference))).toBe("REQUEST_NOT_PAYABLE");
  });

  it("refuses approval of a foreign intent with the reference, and after void, expiry or a moved address", async () => {
    const t = await setup();
    const payer = await person(db.pool);
    expect(await code(t.invoices.assertMayApprove(payer, hex(), t.reference))).toBe("REQUEST_NOT_PAYABLE");
    expect(await code(t.invoices.assertMayApprove(payer, hex(), null))).toBe("OK");
    const { intentId } = await t.invoices.pay(payer, t.token, CHOICES);
    expect(await code(t.invoices.assertMayApprove(await person(db.pool), intentId, t.reference))).toBe("REQUEST_NOT_PAYABLE");
    t.moved.set(t.owner, null);
    expect(await code(t.invoices.assertMayApprove(payer, intentId, t.reference))).toBe("REQUEST_NOT_PAYABLE");
    t.moved.delete(t.owner);
    t.engine.set(intentId, "SUBMITTED");
    await t.invoices.void(t.owner, t.id);
    expect(await code(t.invoices.assertMayApprove(payer, intentId, t.reference))).toBe("REQUEST_NOT_PAYABLE");
    // It was already on its way: recorded, not paid, and not lost.
    t.engine.confirm(intentId);
    await t.invoices.sweep();
    expect(await status(t)).toBe("VOID");
    expect(await payments(t)).toMatchObject([{ settles: false, exception: "AFTER_VOID" }]);
  });
});

describe("payments that do not pay", () => {
  it("records each as what it is and stays unpaid", async () => {
    const cases = [
      ["UNDER", { atoms: "9999999" }], ["OVER", { atoms: "10000001" }], ["WRONG_ASSET", { assetId: USDC.id }],
      ["WRONG_ASSET", { assetId: "other:FAKE" }], ["WRONG_RECIPIENT", { recipientAddress: `C${"E".repeat(55)}` }],
      ["LATE", { landedBy: new Date(Date.now() + 100 * 86400_000).toISOString() }],
    ] as const;
    for (const [exception, over] of cases) {
      const t = await setup();
      const { intentId } = await t.invoices.pay(await person(db.pool), t.token, CHOICES);
      const effect = t.engine.confirm(intentId, over);
      await t.invoices.record(effect);
      await t.invoices.record(effect);
      expect(await status(t)).toBe("ISSUED");
      expect(await payments(t)).toMatchObject([{ settles: false, exception }]);
      expect((await t.invoices.get(t.owner, t.id)).openExceptions).toBe(1);
    }
  });

  it("records a second payer as a duplicate, even when both are confirmed at once", async () => {
    const t = await setup();
    const effects = [0, 1, 2].map((i) => t.chain.transfer(t.address, "10000000", { memoHash: t.reference, from: G(`p${i}`) }));
    await Promise.all(effects.flatMap((e) => [t.invoices.observe(e), t.invoices.observe(e)]));
    const rows = await payments(t);
    expect(rows.filter((p) => p.settles)).toHaveLength(1);
    expect(rows.map((p) => p.exception).sort()).toEqual(["DUPLICATE", "DUPLICATE", null]);
    // Two members, one through the engine and one by reference, under different intents.
    const u = await setup();
    const { intentId } = await u.invoices.pay(await person(db.pool), u.token, CHOICES);
    const first = u.engine.confirm(intentId);
    await u.invoices.record({ ...first, intentId: hex(), txHash: hex(), payerId: await person(db.pool) });
    await u.invoices.record(first);
    expect((await payments(u)).map((p) => p.exception).sort()).toEqual(["DUPLICATE", null]);
  });

  it("never counts one transfer twice, for two invoices, or under changed facts", async () => {
    const t = await setup();
    const u = await setup();
    const paid = t.chain.transfer(t.address, "10000000", { memoHash: t.reference });
    await t.invoices.observe(paid);
    expect(await code(t.invoices.observe({ ...paid, atoms: "1" }))).toBe("PAYMENT_CONFLICT");
    expect(await code(u.invoices.observe({ ...paid, to: u.address, memoHash: u.reference }))).toBe("PAYMENT_CONFLICT");
    expect(await code(u.invoices.attach(u.owner, u.id, { txHash: paid.txHash }))).toBe("PAYMENT_NOT_FOUND");
    expect(await u.invoices.observe(u.chain.transfer(u.address, "10000000"))).toBeNull();
    expect(await u.invoices.observe(u.chain.transfer(`C${"F".repeat(55)}`, "10000000", { memoHash: u.reference }))).toBeNull();
    expect(await code(u.invoices.observe({ ...u.chain.transfer(u.address, "1"), networkId: "b".repeat(64) }))).toBe("REQUEST_INVALID");
    expect(await status(u)).toBe("ISSUED");
    await expect(db.pool.query("UPDATE invoices SET state = 'PAID' WHERE id = $1", [u.id])).rejects.toThrow(/no verified payment/);
    await expect(db.pool.query(
      `INSERT INTO invoice_payments (id, invoice_id, network_id, tx_hash, op_index, ledger, paid_at, from_address, to_address, asset_id, atoms, settles)
       VALUES ($1,$2,$3,$4,0,1,now(),'x',$5,$6,9999999,true)`, [randomUUID(), u.id, NETWORK, hex(), u.address, XLM.id])).rejects.toThrow(/cannot pay/);
    await expect(db.pool.query("UPDATE invoice_payments SET atoms = 1 WHERE invoice_id = $1", [t.id])).rejects.toThrow(/immutable/);
    await expect(db.pool.query("DELETE FROM invoice_payments WHERE invoice_id = $1", [t.id])).rejects.toThrow(/never deleted/);
  });
});

describe("dealing with exceptions", () => {
  it("does not count again a payment the engine proved without a transaction hash", async () => {
    const t = await setup();
    const payer = await person(db.pool);
    const { intentId } = await t.invoices.pay(payer, t.token, CHOICES);
    const effect = t.engine.confirm(intentId, { txHash: null });
    await t.invoices.record(effect);
    const same = t.chain.transfer(t.address, "10000000", { from: effect.payerAddress });
    expect(await code(t.invoices.attach(t.owner, t.id, { txHash: same.txHash }))).toBe("PAYMENT_CONFLICT");
    expect(await payments(t)).toHaveLength(1);
  });

  it("attaches an unmarked payment without paying, and accepts only an exact one", async () => {
    const t = await setup();
    const short = t.chain.transfer(t.address, "1");
    const exact = t.chain.transfer(t.address, "10000000");
    const old = t.chain.transfer(t.address, "10000000", { closedAt: "2020-01-01T00:00:00.000Z" });
    expect(await code(t.invoices.attach(t.owner, t.id, { txHash: hex() }))).toBe("PAYMENT_NOT_FOUND");
    expect(await code(t.invoices.attach(t.owner, t.id, { txHash: old.txHash }))).toBe("PAYMENT_NOT_FOR_INVOICE");
    const other = await setup();
    const theirs = t.chain.transfer(t.address, "10000000", { memoHash: other.reference });
    expect(await code(t.invoices.attach(t.owner, t.id, { txHash: theirs.txHash }))).toBe("PAYMENT_NOT_FOR_INVOICE");
    await t.invoices.attach(t.owner, t.id, { txHash: short.txHash });
    const after = await t.invoices.attach(t.owner, t.id, { txHash: exact.txHash });
    expect(after.status).toBe("ISSUED");
    expect(after.payments.map((p) => p.exception).sort()).toEqual(["UNBOUND", "UNDER"]);
    const id = (exception: string) => after.payments.find((p) => p.exception === exception)!.id;
    expect(await code(t.invoices.resolve(t.owner, t.id, id("UNDER"), { action: "ACCEPT" }))).toBe("RESOLUTION_REFUSED");
    expect(await code(other.invoices.resolve(other.owner, other.id, id("UNBOUND"), { action: "ACCEPT" }))).toBe("RESOURCE_NOT_FOUND");
    expect((await t.invoices.resolve(t.owner, t.id, id("UNBOUND"), { action: "ACCEPT" })).status).toBe("PAID");
    expect(await code(t.invoices.resolve(t.owner, t.id, id("UNBOUND"), { action: "ACCEPT" }))).toBe("OK");
    expect(await code(t.invoices.resolve(t.owner, t.id, id("UNBOUND"), { action: "KEEP" }))).toBe("RESOLUTION_REFUSED");
    expect(await code(t.invoices.resolve(t.owner, t.id, id("UNDER"), { action: "KEEP", note: "settled by hand" }))).toBe("OK");
  });

  it("counts a refund only when the ledger shows it going back", async () => {
    const t = await setup();
    const over = t.chain.transfer(t.address, "15000000", { memoHash: t.reference, from: G("buyer"), closedAt: new Date(Date.now() - 1000).toISOString() });
    await t.invoices.observe(over);
    const paymentId = (await payments(t))[0]!.id;
    const refund = (refundTxHash: string) => code(t.invoices.resolve(t.owner, t.id, paymentId, { action: "REFUND", refundTxHash }));
    const back = (atoms: string, extra = {}) => t.chain.transfer(G("buyer"), atoms, { from: t.address, ...extra }).txHash;
    expect(await refund(hex())).toBe("REFUND_NOT_PROVEN");
    expect(await refund(over.txHash)).toBe("REFUND_NOT_PROVEN");
    expect(await refund(back("4999999"))).toBe("REFUND_NOT_PROVEN");
    expect(await refund(back("15000001"))).toBe("REFUND_NOT_PROVEN");
    expect(await refund(back("5000000", { to: G("somebody") }))).toBe("REFUND_NOT_PROVEN");
    expect(await refund(back("5000000", { from: G("somebody") }))).toBe("REFUND_NOT_PROVEN");
    expect(await refund(back("5000000", { assetId: USDC.id }))).toBe("REFUND_NOT_PROVEN");
    expect(await refund(back("5000000", { closedAt: "2020-01-01T00:00:00.000Z" }))).toBe("REFUND_NOT_PROVEN");
    const good = back("5000000");
    expect(await refund(good)).toBe("OK");
    expect((await payments(t))[0]).toMatchObject({ resolution: "REFUNDED", refundTxHash: good, settles: false });
    expect(await status(t)).toBe("ISSUED");
    // The same refund proves nothing a second time.
    const second = t.chain.transfer(t.address, "5000000", { memoHash: t.reference, from: G("buyer"), closedAt: new Date(Date.now() - 5000).toISOString() });
    await t.invoices.observe(second);
    const next = (await payments(t)).find((p) => p.txHash === second.txHash)!.id;
    expect(await code(t.invoices.resolve(t.owner, t.id, next, { action: "REFUND", refundTxHash: good }))).toBe("REFUND_NOT_PROVEN");
  });
});

describe("a guest", () => {
  it("pays from their own wallet with no account, and sees only their own payment", async () => {
    const t = await setup();
    const users = async () => (await db.pool.query("SELECT count(*)::int AS n FROM users")).rows[0].n as number;
    const before = await users();
    const key = token43();
    const tx = await t.invoices.guestPay(t.token, { from: G("guest"), attemptKey: key }, "c");
    expect(await t.invoices.guestPay(t.token, { from: G("guest"), attemptKey: key }, "c")).toEqual(tx);
    expect(t.chain.built).toHaveLength(1);
    expect(t.chain.built[0]).toMatchObject({ to: t.address, atoms: "10000000", reference: t.reference });
    expect(Date.parse(tx.validUntil) - Date.now()).toBeLessThanOrEqual(120_000);
    expect(t.chain.built[0]!.validUntil).toBe(tx.validUntil);
    // Somebody else with the same link learns nothing and starts nothing.
    expect(await code(t.invoices.guestPay(t.token, { from: G("guest"), attemptKey: token43() }, "c"))).toBe("INVOICE_PAYING");
    expect(await code(t.invoices.guestPay(t.token, { from: G("thief"), attemptKey: key }, "c"))).toBe("INVOICE_PAYING");
    expect(await code(t.invoices.guestStatus(t.token, token43()))).toBe("RESOURCE_NOT_FOUND");
    expect(await t.invoices.guestStatus(t.token, key)).toMatchObject({ status: "AWAITING_PAYMENT", receipt: null });
    expect(await status(t)).toBe("PAYMENT_PENDING");
    t.chain.transfer(t.address, "10000000", { txHash: tx.txHash, from: G("guest"), memoHash: t.reference });
    expect(await t.invoices.guestStatus(t.token, key)).toMatchObject({ status: "CONFIRMED", receipt: { settles: true, exception: null, txHash: tx.txHash } });
    expect(await status(t)).toBe("PAID");
    expect(await users()).toBe(before);
  });

  it("stays uncertain until the ledger shows the transaction can no longer land", async () => {
    const t = await setup();
    const key = token43();
    const tx = await t.invoices.guestPay(t.token, { from: G("guest"), attemptKey: key }, "c");
    const open = async () => (await t.invoices.guestStatus(t.token, key)).status;
    t.advance(121);
    // Time alone proves nothing.
    expect(await open()).toBe("AWAITING_PAYMENT");
    expect(await code(t.invoices.guestPay(t.token, { from: G("guest"), attemptKey: key }, "c"))).toBe("INVOICE_PAYING");
    t.chain.outage(true);
    expect(await code(open().then(() => null))).toBe("READ_UNAVAILABLE");
    t.chain.outage(false);
    t.chain.known.set(tx.txHash, { state: "CONFIRMED", transfers: [] });
    expect(await code(open().then(() => null))).toBe("READ_UNAVAILABLE");
    t.chain.known.delete(tx.txHash);
    t.chain.close();
    expect(await open()).toBe("EXPIRED");
    expect(await code(t.invoices.guestPay(t.token, { from: G("guest"), attemptKey: key }, "c"))).toBe("OK");
    const failed = t.chain.built.at(-1)!.txHash;
    t.chain.known.set(failed, { state: "FAILED" });
    expect(await open()).toBe("FAILED");
    expect(await status(t)).toBe("ISSUED");
  });

  it("keeps the token only as a hash, says nothing about a revoked one and never puts it in a path or an error", async () => {
    const t = await setup();
    await t.invoices.guestPay(t.token, { from: G("guest"), attemptKey: token43() }, "c");
    const member = await setup();
    const held = await member.invoices.pay(await person(db.pool), member.token, { checkoutToken: member.token, ...CHOICES });
    expect(member.engine.intents.get(held.intentId)!.choices).not.toContain(member.token);
    expect((await db.pool.query("SELECT 1 FROM invoice_attempts WHERE position($1 IN choices::text) > 0", [member.token])).rowCount).toBe(0);
    const { rows } = await db.pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'");
    for (const { table_name } of rows) {
      const found = await db.pool.query(`SELECT 1 FROM "${table_name}" r WHERE position($1 IN row_to_json(r)::text) > 0`, [t.token]);
      expect([table_name, found.rowCount]).toEqual([table_name, 0]);
    }
    for (const route of Object.values(INVOICE_ROUTES)) expect(route.path).not.toContain(":token");
    await t.invoices.revokeLink(t.owner, t.id, t.linkId);
    for (const token of [t.token, token43(), "short", `${t.token}x`, ""]) {
      for (const call of [() => t.invoices.checkout(token), () => t.invoices.guestPay(token, { from: G("g"), attemptKey: token43() }, "c"),
        () => t.invoices.guestStatus(token, token43())]) {
        const error = await call().then(() => null, (e: { code: string; message: string; detail: unknown }) => e);
        expect(error!.code).toBe("RESOURCE_NOT_FOUND");
        expect(JSON.stringify([error!.message, error!.detail])).toBe('["RESOURCE_NOT_FOUND",{}]');
      }
    }
  });
});

describe("holding an invoice", () => {
  const guest = (t: Awaited<ReturnType<typeof setup>>, caller: string, key = token43()) => t.invoices.guestPay(t.token, { from: G(caller), attemptKey: key }, caller);
  /** The hold runs out and the ledger shows the transaction never landed. */
  const lapse = async (t: Awaited<ReturnType<typeof setup>>) => {
    t.advance(121);
    t.chain.close();
    await t.invoices.sweep();
  };

  it("allows a caller two holds that come to nothing, then ten minutes' pause, whatever keys they make up", async () => {
    const t = await setup();
    for (let i = 0; i < 2; i++) {
      expect(await code(guest(t, "abuser"))).toBe("OK");
      await lapse(t);
    }
    expect(await code(guest(t, "abuser"))).toBe("HOLD_LIMIT");
    // Somebody else is not held up by it.
    expect(await code(guest(t, "honest"))).toBe("OK");
    await lapse(t);
    expect(await code(guest(t, "abuser"))).toBe("HOLD_LIMIT");
    t.advance(600);
    for (let i = 0; i < 2; i++) {
      expect(await code(guest(t, "abuser"))).toBe("OK");
      await lapse(t);
    }
    expect(await code(guest(t, "abuser"))).toBe("HOLD_LIMIT");
  });

  it("never lengthens a hold for its holder, member or guest", async () => {
    const t = await setup();
    const key = token43();
    const first = await guest(t, "g", key);
    t.advance(100);
    expect((await guest(t, "g", key)).validUntil).toBe(first.validUntil);
    const u = await setup();
    const payer = await person(db.pool);
    const { intentId } = await u.invoices.pay(payer, u.token, CHOICES);
    u.advance(100);
    expect((await u.invoices.pay(payer, u.token, CHOICES)).intentId).toBe(intentId);
    u.advance(21);
    const again = (await u.invoices.pay(payer, u.token, CHOICES)).intentId;
    expect(again).not.toBe(intentId);
    u.advance(121);
    expect(await code(u.invoices.pay(payer, u.token, CHOICES))).toBe("HOLD_LIMIT");
    expect(await code(u.invoices.pay(await person(db.pool), u.token, CHOICES))).toBe("OK");
  });

  it("lets the business give back an unsigned hold and replace the link, never one that might land", async () => {
    const t = await setup();
    const payer = await person(db.pool);
    const { intentId } = await t.invoices.pay(payer, t.token, CHOICES);
    expect((await t.invoices.releaseHold(t.owner, t.id)).status).toBe("ISSUED");
    expect(t.engine.intents.get(intentId)!.status.state).toBe("CANCELLED");
    await t.invoices.revokeLink(t.owner, t.id, t.linkId);
    expect(await code(t.invoices.pay(payer, t.token, CHOICES))).toBe("RESOURCE_NOT_FOUND");
    const link = await t.invoices.createLink(t.owner, t.id);
    for (const state of ["AWAITING_SIGNATURE", "SIGNED", "SUBMITTED", "UNKNOWN"] as const) {
      const u = await setup();
      const held = (await u.invoices.pay(payer, u.token, CHOICES)).intentId;
      u.engine.set(held, state);
      u.advance(3600);
      expect([state, await code(u.invoices.releaseHold(u.owner, u.id))]).toEqual([state, "INVOICE_PAYING"]);
      expect(await status(u)).toBe("PAYMENT_PENDING");
    }
    t.token = link.token;
    await guest(t, "g");
    expect(await code(t.invoices.releaseHold(t.owner, t.id))).toBe("INVOICE_PAYING");
  });

  it("records whatever lands anyway as a second payment, never losing it", async () => {
    const t = await setup();
    const tx = await guest(t, "slow");
    await lapse(t);
    const payer = await person(db.pool);
    const { intentId } = await t.invoices.pay(payer, t.token, CHOICES);
    await t.invoices.releaseHold(t.owner, t.id);
    await t.invoices.observe(t.chain.transfer(t.address, "10000000", { memoHash: t.reference }));
    // The released guest transaction and the given-back intent both turn out to have happened.
    await t.invoices.observe(t.chain.transfer(t.address, "10000000", { txHash: tx.txHash }));
    await t.invoices.record(t.engine.confirm(intentId));
    expect((await payments(t)).map((p) => p.exception).sort()).toEqual(["DUPLICATE", "DUPLICATE", null]);
  });
});

describe("roles", () => {
  it("limits each role to its own actions and hides the business from everyone else", async () => {
    const s = service(db.pool);
    const t = await issued(db.pool, s);
    await s.invoices.observe(s.chain.transfer(t.address, "1", { memoHash: t.reference }));
    const paymentId = (await s.invoices.get(t.owner, t.id)).payments[0]!.id;
    const people = {
      OWNER: await colleague(db.pool, s, t.owner, t.businessId, ["OWNER"]),
      BILLING: await colleague(db.pool, s, t.owner, t.businessId, ["BILLING"]),
      VIEWER: await colleague(db.pool, s, t.owner, t.businessId, ["VIEWER"]),
      WALLET: await colleague(db.pool, s, t.owner, t.businessId, ["WALLET"]),
    };
    const stranger = await person(db.pool);
    const actions: [string, string[], (u: string) => Promise<unknown>][] = [
      ["business", ["OWNER", "BILLING", "VIEWER", "WALLET"], (u) => s.invoices.businesses.view(u, t.businessId)],
      ["audit", ["OWNER", "BILLING", "VIEWER", "WALLET"], (u) => s.invoices.businesses.auditLog(u, t.businessId)],
      ["read", ["OWNER", "BILLING", "VIEWER", "WALLET"], (u) => s.invoices.get(u, t.id)],
      ["list", ["OWNER", "BILLING", "VIEWER", "WALLET"], (u) => s.invoices.list(u, t.businessId)],
      ["export", ["OWNER", "BILLING", "VIEWER", "WALLET"], (u) => s.invoices.exportCsv(u, t.businessId)],
      ["roles", ["OWNER"], (u) => s.invoices.businesses.setRoles(u, TEST_SESSION_HASH(u), t.businessId, { personId: stranger, roles: [] })],
      ["draft", ["BILLING"], (u) => s.invoices.create(u, t.businessId, randomUUID(), { title: "n", assetId: XLM.id, amountAtoms: "1" })],
      ["link", ["BILLING"], (u) => s.invoices.createLink(u, t.id)],
      ["revoke", ["BILLING", "OWNER"], (u) => s.invoices.revokeLink(u, t.id, t.linkId)],
      ["attach", ["BILLING", "WALLET"], (u) => s.invoices.attach(u, t.id, { txHash: hex() })],
      ["resolve", ["WALLET"], (u) => s.invoices.resolve(u, t.id, paymentId, { action: "ACCEPT" })],
      ["issue", ["BILLING"], (u) => s.invoices.prepareIssue(u, t.id)],
      ["revise", ["BILLING"], (u) => s.invoices.revise(u, t.id, { title: "n", assetId: XLM.id, amountAtoms: "0" })],
      ["void", ["BILLING"], (u) => s.invoices.void(u, randomUUID())],
    ];
    for (const [name, allowed, act] of actions) {
      // `receiving` and `void` change what the others look at, so they are checked after.
      if (name === "void") continue;
      expect([name, await code(act(stranger))]).toEqual([name, "RESOURCE_NOT_FOUND"]);
      for (const [role, user] of Object.entries(people)) {
        const got = await code(act(user));
        expect([name, role, got === "ROLE_REQUIRED"]).toEqual([name, role, !allowed.includes(role)]);
      }
    }
    for (const u of [people.OWNER, people.BILLING, people.VIEWER]) expect(await code(s.invoices.businesses.setReceiving(u, TEST_SESSION_HASH(u), t.businessId))).toBe("ROLE_REQUIRED");
    for (const u of [people.OWNER, people.WALLET, people.VIEWER]) expect(await code(s.invoices.void(u, t.id))).toBe("ROLE_REQUIRED");
    expect(await code(s.invoices.void(stranger, t.id))).toBe("RESOURCE_NOT_FOUND");
    expect((await s.invoices.businesses.view(people.VIEWER, t.businessId)).members).toEqual([]);
    expect((await s.invoices.businesses.list(stranger)).businesses).toEqual([]);
    expect(await code(s.invoices.businesses.setRoles(t.owner, await confirmRoles(db.pool, t.owner, t.businessId, stranger, ["VIEWER"]), t.businessId, { personId: stranger, roles: ["VIEWER"] }))).toBe("CANNOT_GRANT");
    const missing = randomUUID();
    expect(await code(s.invoices.businesses.setRoles(t.owner, await confirmRoles(db.pool, t.owner, t.businessId, missing, ["VIEWER"]), t.businessId, { personId: missing, roles: ["VIEWER"] }))).toBe("CANNOT_GRANT");
    // An ID from another business's invoice or link reaches nothing.
    const other = await issued(db.pool, s);
    expect(await code(s.invoices.get(t.owner, other.id))).toBe("RESOURCE_NOT_FOUND");
    expect(await code(s.invoices.revokeLink(t.owner, t.id, other.linkId))).toBe("RESOURCE_NOT_FOUND");
    expect((await s.invoices.list(t.owner, t.businessId, { before: other.id })).invoices).toEqual([]);
  });

  it("keeps an owner, audits changes and stops paying to a removed controller", async () => {
    const t = await setup();
    const business = t.invoices.businesses;
    expect(await code(business.setRoles(t.owner, await confirmRoles(db.pool, t.owner, t.businessId, t.owner, ["BILLING"]), t.businessId, { personId: t.owner, roles: ["BILLING"] }))).toBe("LAST_OWNER");
    const second = await colleague(db.pool, t, t.owner, t.businessId, ["OWNER"]);
    const h1 = await confirmRoles(db.pool, t.owner, t.businessId, second, []);
    const h2 = await confirmRoles(db.pool, second, t.businessId, t.owner, []);
    const both = await Promise.all([
      code(business.setRoles(t.owner, h1, t.businessId, { personId: second, roles: [] })),
      code(business.setRoles(second, h2, t.businessId, { personId: t.owner, roles: [] })),
    ]);
    expect(both.filter((r) => r === "OK")).toHaveLength(1);
    const survivor = both[0] === "OK" ? t.owner : second;
    if (survivor === second) {
      // The first owner, who set the address, is gone, and their address with them.
      expect((await business.view(second, t.businessId)).receiving).toBeNull();
    } else {
      await business.setRoles(t.owner, await confirmRoles(db.pool, t.owner, t.businessId, t.owner, ["OWNER"]), t.businessId, { personId: t.owner, roles: ["OWNER"] });
      expect((await business.view(t.owner, t.businessId)).receiving).toBeNull();
    }
    expect(await code(t.invoices.pay(await person(db.pool), t.token, CHOICES))).toBe("INVOICE_ADDRESS_CHANGED");
    expect(await code(t.invoices.guestPay(t.token, { from: G("g"), attemptKey: token43() }, "c"))).toBe("INVOICE_ADDRESS_CHANGED");
    const actions = (await business.auditLog(survivor, t.businessId)).entries.map((e) => e.action);
    expect(actions).toContain("ROLES_SET");
    expect(actions).toContain("RECEIVING_SET");
    expect(actions).toContain("RECEIVING_CLEARED");
    await expect(db.pool.query("DELETE FROM business_audit")).rejects.toThrow(/immutable/);
  });
});

describe("billing text at rest", () => {
  const key = (id: string) => `${id}:${randomBytes(32).toString("base64")}`;
  const unreadable = "CAPABILITY_UNAVAILABLE";

  it("is sealed, and does not open in another row, field or business", async () => {
    const s = service(db.pool);
    const t = await issued(db.pool, s, { title: "Secret order for J." });
    const draft = await s.invoices.create(t.owner, t.businessId, randomUUID(), { title: "Other title", details: "Other details", assetId: XLM.id, amountAtoms: "3" });
    const u = await issued(db.pool, s);
    const stored = async (id: string) => (await db.pool.query<{ title: string; details: string | null }>("SELECT title, details FROM invoices WHERE id = $1", [id])).rows[0]!;
    expect((await stored(t.id)).title).toMatch(/^enc1:/);
    expect(JSON.stringify((await db.pool.query("SELECT * FROM invoices")).rows)).not.toMatch(/Secret order|Other title|Other details/);
    const mine = await stored(draft.id);
    const swaps: [string, string, unknown[]][] = [
      ["another row", "UPDATE invoices SET title = $2 WHERE id = $1", [draft.id, (await stored(t.id)).title]],
      ["another field", "UPDATE invoices SET title = $2 WHERE id = $1", [draft.id, mine.details]],
      ["another business", "UPDATE invoices SET title = $2 WHERE id = $1", [draft.id, (await stored(u.id)).title]],
      ["moved business", "UPDATE invoices SET title = $2, business_id = $3, number = 999 WHERE id = $1", [draft.id, mine.title, u.businessId]],
      ["plain text", "UPDATE invoices SET title = 'enc1:t:AAAA:AAAA' WHERE id = $1", [draft.id]],
    ];
    for (const [name, sql, values] of swaps) {
      await forge(sql, values);
      const reader = name === "moved business" ? u.owner : t.owner;
      expect([name, await code(s.invoices.get(reader, draft.id))]).toEqual([name, unreadable]);
      await forge("UPDATE invoices SET title = $2, business_id = $3, number = 2 WHERE id = $1", [draft.id, mine.title, t.businessId]);
    }
    await expect(forge("UPDATE invoices SET title = 'raw' WHERE id = $1", [draft.id])).rejects.toThrow(/check constraint/);
    expect((await s.invoices.get(t.owner, draft.id)).title).toBe("Other title");
  });

  it("is refused without a key, follows a rotation and seals notes too", async () => {
    const [old, next] = [key("old"), key("next")];
    const first = service(db.pool, { keys: old });
    const t = await issued(db.pool, first, { title: "Kept across rotation" });
    const rotated = service(db.pool, { keys: `${next},${old}` });
    expect((await rotated.invoices.checkout(t.token)).title).toBe("Kept across rotation");
    const after = await rotated.invoices.create(t.owner, t.businessId, randomUUID(), { title: "After", assetId: XLM.id, amountAtoms: "1" });
    expect(await code(first.invoices.get(t.owner, after.id))).toBe(unreadable);
    expect(await code(service(db.pool, { keys: next }).invoices.get(t.owner, t.id))).toBe(unreadable);

    const none = service(db.pool, { keys: null });
    expect(await code(none.invoices.create(t.owner, t.businessId, randomUUID(), { title: "x", assetId: XLM.id, amountAtoms: "1" }))).toBe(unreadable);
    expect(await code(none.invoices.checkout(t.token))).toBe(unreadable);
    expect(await code(none.invoices.exportCsv(t.owner, t.businessId))).toBe(unreadable);
    // Reconciliation needs none of it.
    expect(await code(none.invoices.observe(none.chain.transfer(t.address, "4", { memoHash: t.reference })))).toBe("OK");

    const paymentId = (await rotated.invoices.get(t.owner, t.id)).payments[0]!.id;
    expect((await rotated.invoices.resolve(t.owner, t.id, paymentId, { action: "KEEP", note: "called the buyer" })).payments[0]!.note).toBe("called the buyer");
    expect((await db.pool.query("SELECT note FROM invoice_payments WHERE id = $1", [paymentId])).rows[0].note).toMatch(/^enc1:next:/);
  });

  it("logs who read and exported, without contents", async () => {
    const t = await setup({ title: "Private words" });
    await t.invoices.get(t.owner, t.id);
    await t.invoices.list(t.owner, t.businessId);
    await t.invoices.exportCsv(t.owner, t.businessId);
    await t.invoices.checkout(t.token);
    expect(await code(t.invoices.get(await person(db.pool), t.id))).toBe("RESOURCE_NOT_FOUND");
    const { rows } = await db.pool.query("SELECT * FROM invoice_access_log WHERE business_id = $1 ORDER BY id", [t.businessId]);
    expect(rows.map((r) => [r.action, r.actor, r.link_id])).toEqual([["READ", t.owner, null], ["LIST", t.owner, null], ["EXPORT", t.owner, null], ["CHECKOUT", null, t.linkId]]);
    expect(JSON.stringify(rows)).not.toContain("Private words");
    await expect(db.pool.query("DELETE FROM invoice_access_log")).rejects.toThrow(/immutable/);
  });
});

describe("records", () => {
  it("revises by voiding, and exports without formulas", async () => {
    const t = await setup({ title: "=HYPERLINK(\"x\")" });
    const next = await t.invoices.revise(t.owner, t.id, { title: "Order 1 again", assetId: XLM.id, amountAtoms: "2" });
    expect(next).toMatchObject({ number: t.invoice.number, revision: 2, replaces: t.id, status: "DRAFT" });
    expect(await code(t.invoices.revise(t.owner, t.id, { title: "x", assetId: XLM.id, amountAtoms: "2" }))).toBe("INVOICE_CHANGED");
    expect(await t.invoices.checkout(t.token)).toMatchObject({ status: "VOID", amountAtoms: "10000000" });
    const csv = await t.invoices.exportCsv(t.owner, t.businessId);
    expect(csv).toContain("\"'=HYPERLINK(\"\"x\"\")\"");
    expect(csv.split("\r\n")).toHaveLength(4);
    expect(new Set(INVOICE_ERRORS).size).toBe(INVOICE_ERRORS.length);
  });
});

describe("a guest's signed transaction goes through the service", () => {
  const start = async (t: Awaited<ReturnType<typeof setUp>>) => {
    const key = token43();
    const prepared = await t.invoices.guestPay(t.token, { from: G("payer"), attemptKey: key }, "203.0.113.9");
    return { key, prepared, signedXdr: `signed:${prepared.txHash}` };
  };
  const setUp = async (atoms?: string) => {
    const s = service(db.pool);
    return { ...s, ...await issued(db.pool, s, atoms ? { atoms } : {}) };
  };

  it("sends only exactly the prepared one, after recording that it has it", async () => {
    const t = await setUp();
    const { key, signedXdr } = await start(t);
    expect(await code(t.invoices.guestSubmit(t.token, { attemptKey: key, signedXdr: `signed:${hex()}` }))).toBe("GUEST_TRANSACTION_CHANGED");
    expect(await code(t.invoices.guestSubmit(t.token, { attemptKey: token43(), signedXdr }))).toBe("RESOURCE_NOT_FOUND");
    expect(t.chain.sent).toEqual([]);
    expect((await t.invoices.guestStatus(t.token, key)).sent).toBe(false);
    expect(await t.invoices.guestSubmit(t.token, { attemptKey: key, signedXdr })).toMatchObject({ status: "AWAITING_PAYMENT", sent: true, receipt: null });
    expect(t.chain.sent).toEqual([signedXdr]);
  });

  it("keeps it recorded as sent when sending and reading both fail", async () => {
    const t = await setUp();
    const { key, signedXdr } = await start(t);
    t.chain.outage(true);
    expect(await t.invoices.guestSubmit(t.token, { attemptKey: key, signedXdr })).toMatchObject({ status: "AWAITING_PAYMENT", sent: true });
    const { rows } = await db.pool.query("SELECT sent_at, released_at FROM invoice_attempts WHERE invoice_id = $1", [t.id]);
    expect(rows[0].sent_at).not.toBeNull();
    expect(rows[0].released_at).toBeNull();
  });

  it("sends nothing after the time bound, or for a voided invoice", async () => {
    const late = await setUp();
    const a = await start(late);
    late.advance(GUEST_SECONDS + 1);
    await late.invoices.guestSubmit(late.token, { attemptKey: a.key, signedXdr: a.signedXdr });
    expect(late.chain.sent).toEqual([]);
    const voided = await setUp();
    const b = await start(voided);
    await voided.invoices.void(voided.owner, voided.id);
    expect(await code(voided.invoices.guestSubmit(voided.token, { attemptKey: b.key, signedXdr: b.signedXdr }))).toBe("INVOICE_NOT_PAYABLE");
    expect(voided.chain.sent).toEqual([]);
  });

  it("shows a paid link its receipt, and no payer address", async () => {
    const t = await setUp();
    const { key, prepared, signedXdr } = await start(t);
    expect((await t.invoices.checkout(t.token)).receipt).toBeNull();
    const transfer = t.chain.transfer(t.address, "10000000", { txHash: prepared.txHash, from: G("payer"), memoHash: t.reference });
    expect(await t.invoices.guestSubmit(t.token, { attemptKey: key, signedXdr })).toMatchObject({ status: "CONFIRMED", sent: true });
    const seen = await t.invoices.checkout(t.token);
    expect(seen.receipt).toMatchObject({ txHash: transfer.txHash, amountAtoms: "10000000", toAddress: t.address, exception: null });
    expect(JSON.stringify(seen)).not.toContain(G("payer"));
  });
});

describe("the payment ID binds an approval to one signed invoice", () => {
  const make = async () => {
    const s = service(db.pool);
    const t = { ...s, ...await issued(db.pool, s) };
    return { ...t, hash: t.invoice.descriptorHash! };
  };

  it("is derived from the invoice and the attempt, as the example says", async () => {
    const t = await make();
    const payer = await person(db.pool);
    const paid = await t.invoices.pay(payer, t.token, CHOICES);
    expect(paid.attempt).toBe(1);
    expect(paid.intentId).toBe(await invoicePaymentId(t.hash, 1));
    const [, hash, id] = payInvoiceResponseSchema.description!.match(/descriptorHash "([0-9a-f]{64})", attempt 2, intentId "([0-9a-f]{64})"/)!;
    expect(await invoicePaymentId(hash!, 2)).toBe(id);
  });

  it("never gives two payers at the same moment, or one after a lapsed hold, the same ID", async () => {
    const t = await make();
    const [first, second] = [await person(db.pool), await person(db.pool)];
    const both = await Promise.all([first, second].map((p) => code(t.invoices.pay(p, t.token, CHOICES))));
    expect(both.sort()).toEqual(["INVOICE_PAYING", "OK"]);
    const winner = (await db.pool.query("SELECT payer, intent_id FROM invoice_attempts WHERE invoice_id = $1", [t.id])).rows[0];
    t.advance(HOLD_SECONDS + 1);
    const other = winner.payer === first ? second : first;
    const next = await t.invoices.pay(other, t.token, CHOICES);
    expect(next.attempt).toBe(2);
    expect(next.intentId).toBe(await invoicePaymentId(t.hash, 2));
    expect(next.intentId).not.toBe(winner.intent_id);
  });

  it("refuses an approval once the record points the intent at another invoice", async () => {
    const t = await make();
    const b = await make();
    const payer = await person(db.pool);
    const { intentId } = await t.invoices.pay(payer, t.token, CHOICES);
    await t.invoices.assertMayApprove(payer, intentId, t.reference);
    // Both invoices ask the same amount; only the ID tells them apart.
    await forge("UPDATE invoice_attempts SET invoice_id = $1, link_id = $2 WHERE intent_id = $3", [b.id, b.linkId, intentId]);
    expect(await code(t.invoices.assertMayApprove(payer, intentId, t.reference))).toBe("REQUEST_NOT_PAYABLE");
  });

  it("keeps the same payer's hold when the fee rose, gives the retry a new ID, and counts nothing against them", async () => {
    const t = await make();
    const [payer, other] = [await person(db.pool), await person(db.pool)];
    let last = await t.invoices.pay(payer, t.token, CHOICES);
    for (let n = 2; n <= 1 + MAX_REPRICES; n++) {
      t.engine.set(last.intentId, "CANCELLED", true, "FEE_ROSE:200000");
      expect((await t.invoices.sweep()).filter((r) => r.id === t.id)).toEqual([]);
      expect(await code(t.invoices.pay(other, t.token, CHOICES))).toBe("INVOICE_PAYING");
      const again = await t.invoices.pay(payer, t.token, { ...CHOICES, maxFeeAtoms: "2000000" });
      expect(again.attempt).toBe(n);
      expect(again.intentId).toBe(await invoicePaymentId(t.hash, n));
      expect(await code(t.invoices.assertMayApprove(payer, again.intentId, t.reference))).toBe("OK");
      expect(await code(t.invoices.assertMayApprove(payer, last.intentId, t.reference))).toBe("REQUEST_NOT_PAYABLE");
      last = again;
    }
  });

  it("gives up a repriced hold that is not taken up, without counting it", async () => {
    const t = await make();
    const payer = await person(db.pool);
    for (let n = 0; n < 2; n++) {
      const { intentId } = await t.invoices.pay(payer, t.token, CHOICES);
      t.engine.set(intentId, "CANCELLED", true, "FEE_ROSE:200000");
      await t.invoices.sweep();
      t.advance(HOLD_SECONDS + 1);
      await t.invoices.sweep();
    }
    expect(await code(t.invoices.pay(payer, t.token, CHOICES))).toBe("OK");
    const repriced = await db.pool.query("SELECT count(*)::int AS n FROM invoice_attempts WHERE invoice_id = $1 AND outcome = 'REPRICED'", [t.id]);
    expect(repriced.rows[0].n).toBe(2);
  });
});
