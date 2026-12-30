/**
 * The engine against the local Postgres. The chain is the labelled fixture RPC, the router, prices and receipts are
 * fixtures: this shows what the application does with such answers, and nothing about testnet.
 */
import { createHash, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { scValToNative, xdr, type Transaction } from "@stellar/stellar-sdk";
import { credentialsOf } from "@sync-stellar/chain-stellar";
import { createPool, migrate, readUsage } from "@sync-stellar/ledger";
import { XLM } from "@sync-stellar/registry";
import {
  authNonce, availableBudget, creditBudget, INTENT_STATES, INTENT_TRANSITIONS, readReservation, toExpectedAuth,
  type EngineCheckpoint, type IntentState, type PaymentIntent, type Terms,
} from "../src/index.ts";
import { addressEntry, invocationXdr } from "../../chain-stellar/test/fixtures.ts";
import { accountAt, clean, contractAt, createAndPay, feeConfig, fixtureRouter, fundedDeposit, hex, NETWORK_ID, payment, vaultDeposit } from "./fixtures.ts";
import { harness, limit, sign, type Harness } from "./harness.ts";

let h: Harness;
beforeAll(async () => { h = await harness(); }, 60_000);
afterAll(async () => { await h.db.drop(); });
// Each test starts with no payment in flight: the relayer has one sequence lane.
beforeEach(async () => {
  Object.assign(h.rpc, { now: h.rpc.now + 1000, ledger: h.rpc.ledger + 200, send: "ACCEPT", outcome: "SUCCESS", simulationError: null, minResourceFee: "5000", sent: [] });
  h.rpc.gates = {};
  h.lie(null);
  h.events(true);
  h.facts({});
  h.prices(() => [{ usdcAtomsPerXlm: 2_500_000n, observedAt: h.rpc.now, source: "fixture-a" }, { usdcAtomsPerXlm: 2_500_000n, observedAt: h.rpc.now, source: "fixture-b" }]);
  await h.engine().recover();
});

const usage = async (userId: string) => readUsage(h.db.pool, "ACCOUNT", `payment:${userId}`);
const code = (c: string) => expect.objectContaining({ code: c });

describe("a payment", () => {
  it.each([["payment", payment()], ["account creation and payment", createAndPay()], ["vault deposit", vaultDeposit()], ["funded deposit", fundedDeposit()]] as [string, Terms][])(
    "of kind %s is sent once and confirmed only with its receipt, with the fee settled at what was charged", async (name, terms) => {
      h.facts({ payer: name === "funded deposit" ? "LINKED_WALLET" : name.startsWith("account") ? "NEW_ACCOUNT" : "SYNC_ACCOUNT" });
      const e = h.engine();
      const user = await h.user();
      const before = await availableBudget(h.db.pool, NETWORK_ID);
      const { id, request } = await h.prepared(e, user, terms);
      expect(request.entries).toHaveLength(name === "funded deposit" ? 2 : 1);
      expect(request.signers.map((s) => s.contexts)).toEqual(name === "funded deposit" ? [3, 3] : name === "vault deposit" ? [4] : [3]);
      for (const x of request.entries) expect(credentialsOf(xdr.SorobanAuthorizationEntry.fromXdr(x, "base64"))!.nonce).toBe(authNonce(id));
      expect(await readReservation(h.db.pool, id)).toMatchObject({ state: "HELD", stroops: 120_000n });
      expect(await availableBudget(h.db.pool, NETWORK_ID)).toBe(before - 120_000n);
      await e.authorise(user, id, request.entries.map((x) => sign(x)));
      expect((await e.submit(user, id)).state).toBe("CONFIRMED");
      expect(await h.history(id)).toEqual(["DRAFT", "QUOTED", "AWAITING_SIGNATURE", "SIGNED", "SUBMITTED", "CONFIRMED"]);
      expect((await e.submit(user, id)).state).toBe("CONFIRMED");
      expect(h.rpc.sent).toHaveLength(1);
      expect(await readReservation(h.db.pool, id)).toMatchObject({ state: "SETTLED", actualStroops: 3000n });
      expect(await usage(user)).toEqual({ feeStroops: 3000n, operations: 1 });
      expect(await availableBudget(h.db.pool, NETWORK_ID)).toBe(before - 3000n);
      const { rows } = await h.db.pool.query("SELECT network_fee_stroops::text AS fee, fee_atoms::text AS atoms FROM payment_receipts WHERE intent_id = $1", [id]);
      expect(rows).toEqual([{ fee: "3000", atoms: "30000" }]);
    });

  it("has one intent per idempotency key and is nobody else's", async () => {
    const e = h.engine();
    const [user, other] = [await h.user(), await h.user()];
    const first = await e.create(user, "same-key-1", clean(payment()));
    expect((await e.create(user, "same-key-1", clean(payment()))).id).toBe(first.id);
    await expect(e.create(user, "same-key-1", clean(payment({ amountAtoms: "1" })))).rejects.toEqual(code("IDEMPOTENCY_CONFLICT"));
    for (const call of [e.get, e.quote, e.cancel, e.submit, e.requestSignature]) await expect(call(other, first.id)).rejects.toEqual(code("INTENT_NOT_FOUND"));
    await expect(e.authorise(other, first.id, [])).rejects.toEqual(code("INTENT_NOT_FOUND"));
  });

  it("takes no new writes with the flag off, and still settles what is pending", async () => {
    const e = h.engine();
    const user = await h.user();
    const { id } = await h.authorised(e, user);
    h.rpc.send = "DROP";
    expect((await e.submit(user, id)).state).toBe("UNKNOWN");
    const off = h.engine({ flags: {} });
    await expect(off.create(user, "flags-off-key", clean(payment()))).rejects.toEqual(code("PAYMENTS_DISABLED"));
    h.rpc.now += 600;
    expect((await off.refresh(id)).state).toBe("EXPIRED");
    const unrelayed = h.engine({ flags: { engine: true } });
    const draft = await unrelayed.create(user, "relay-off-key", clean(payment()));
    await expect(unrelayed.quote(user, draft.id)).rejects.toEqual(code("NO_ROUTE"));
  });

  it("refuses a quote without a fresh price and keeps the draft", async () => {
    const e = h.engine();
    const user = await h.user();
    h.prices(() => []);
    const draft = await e.create(user, "stale-price-1", clean(payment()));
    await expect(e.quote(user, draft.id)).rejects.toEqual(code("PRICE_UNAVAILABLE"));
    expect((await e.get(user, draft.id)).state).toBe("DRAFT");
  });

  it("is over when the receiving address changes under the quote, and what was held comes back", async () => {
    const e = h.engine();
    const user = await h.user();
    const p = await h.prepared(e, user);
    h.facts({ recipient: { bindingVersion: 2, canReceive: true } });
    await expect(e.authorise(user, p.id, p.signed)).rejects.toEqual(code("NO_ROUTE"));
    expect((await e.get(user, p.id))).toMatchObject({ state: "CANCELLED", reason: "RECIPIENT_CHANGED" });
    expect(await readReservation(h.db.pool, p.id)).toMatchObject({ state: "SETTLED", actualStroops: 0n });
    expect(await usage(user)).toEqual({ feeStroops: 0n, operations: 0 });
  });

  it("never uses an account that pays for exits as its relayer", () => {
    expect(() => h.engine({ reservedSources: [h.relayer.publicKey] })).toThrow("RELAYER_PAYS_FOR_EXITS");
  });
});

describe("tampering", () => {
  const changes = (i: PaymentIntent): [string, Partial<PaymentIntent>][] => [
    ["fee amount", { fee: { ...i.fee, atoms: "30001" } }], ["fee token", { fee: { ...i.fee, assetId: XLM.id, mode: "XLM" } }],
    ["expiry", { expiresLedger: i.expiresLedger + 1 }], ["intent id", { intentId: hex("other") }],
    ["amount", { terms: { ...i.terms, amountAtoms: "50000001" } }],
    ["recipient", { terms: { ...i.terms, recipient: { ...i.terms.recipient, address: contractAt("mallory") } } }],
    ["payer", { terms: { ...i.terms, payer: { kind: "CONTRACT_C", address: contractAt("someone else") } } }],
    ...(i.terms.kind !== "VAULT_DEPOSIT" ? [] : ([
      ["minimum shares", { terms: { ...i.terms, deposit: { ...i.terms.deposit, minSharesAtoms: "1" } } }],
      ["mandate", { terms: { ...i.terms, deposit: { ...i.terms.deposit, mandateHash: hex("other terms") } } }],
      ["deadline", { terms: { ...i.terms, deposit: { ...i.terms.deposit, deadline: i.terms.deposit.deadline + 1 } } }],
    ] as [string, Partial<PaymentIntent>][])),
  ];

  it.each([["payment", payment()], ["vault deposit", vaultDeposit()]] as [string, Terms][])("with any field of a %s after it was asked for is refused at signing", async (_n, terms) => {
    const e = h.engine();
    const user = await h.user();
    const p = await h.prepared(e, user, terms);
    for (const [name, change] of changes(p.request.intent)) {
      const other = { ...p.request.intent, ...change } as PaymentIntent;
      const [expected] = toExpectedAuth(fixtureRouter.describe(other));
      const forged = sign(p.request.entries[0]!, { root: invocationXdr(expected!.invocation) });
      await expect(e.authorise(user, p.id, [forged]), name).rejects.toEqual(expect.objectContaining({ code: expect.stringMatching(/^(AUTH_MISMATCH|SPONSOR_AUTH_ROOT_MISMATCH|SPONSOR_CALL_NOT_ALLOWED)$/) }));
    }
    const entry = p.request.entries[0]!;
    const refused: [string, string[]][] = [
      ["unsigned", [entry]], ["none", []], ["twice", [p.signed[0]!, p.signed[0]!]], ["nonce", [sign(entry, { nonce: 999n })]],
      ["lifetime", [sign(entry, { expiry: p.request.signatureExpirationLedger + 100 })]],
      ["another signer", [sign(addressEntry(accountAt("x"), toExpectedAuth(p.request.authorisation)[0]!.invocation).toXdr("base64"))]],
    ];
    for (const [name, entries] of refused) await expect(e.authorise(user, p.id, entries), name).rejects.toThrow();
    expect((await e.get(user, p.id)).state).toBe("AWAITING_SIGNATURE");
    expect(h.rpc.sent).toEqual([]);
    await e.authorise(user, p.id, p.signed);
    expect((await e.submit(user, p.id)).state).toBe("CONFIRMED");
  });

  it("by the router port or the simulation stops before anything is held or asked", async () => {
    const user = await h.user();
    const greedy = h.engine({ router: { ...fixtureRouter, describe: (i) => {
      const d = fixtureRouter.describe(i);
      const extra = { ...d.entries[0]!.root.sub.at(-1)! };
      return { ...d, entries: [{ ...d.entries[0]!, root: { ...d.entries[0]!.root, sub: [...d.entries[0]!.root.sub, extra] } }] };
    } } });
    const honest = h.engine();
    const draft = await honest.create(user, "greedy-port-1", clean(payment()));
    const quoted = await honest.quote(user, draft.id);
    h.record(quoted.intent!);
    await expect(greedy.requestSignature(user, draft.id)).rejects.toEqual(code("AUTHORISATION_INVALID"));
    h.rpc.recorded = [...h.rpc.recorded, ...h.rpc.recorded];
    await expect(honest.requestSignature(user, draft.id)).rejects.toEqual(code("AUTH_MISMATCH"));
    expect(await readReservation(h.db.pool, draft.id)).toBeNull();
    expect((await honest.get(user, draft.id)).state).toBe("QUOTED");
  });

  it("with the stored intent is refused by the database, and noticed if that is bypassed", async () => {
    const e = h.engine();
    const user = await h.user();
    const p = await h.authorised(e, user);
    for (const column of ["intent", "intent_hash", "quote", "expires_at", "terms", "terms_hash", "effect_hash", "user_id", "idempotency_key"]) {
      const value = column === "intent" ? "'x'" : column.endsWith("hash") ? `'${hex("t")}'` : column === "user_id" ? `'${await h.user()}'`
        : column === "expires_at" ? "now()" : column === "idempotency_key" ? "'changed-key-1'" : `'{}'`;
      await expect(h.db.pool.query(`UPDATE payment_intents SET ${column} = ${value}, version = version + 1, state = 'FAILED' WHERE id = $1`, [p.id]), column).rejects.toThrow("immutable");
    }
    await expect(h.db.pool.query("DELETE FROM payment_intents WHERE id = $1", [p.id])).rejects.toThrow("never deleted");
    const rewrite = async (from: string, to: string) => {
      await h.db.pool.query("ALTER TABLE payment_intents DISABLE TRIGGER USER");
      await h.db.pool.query(`UPDATE payment_intents SET intent = replace(intent, '"amountAtoms":"${from}"', '"amountAtoms":"${to}"') WHERE id = $1`, [p.id]);
      await h.db.pool.query("ALTER TABLE payment_intents ENABLE TRIGGER USER");
    };
    await rewrite("50000000", "90000000");
    await expect(e.submit(user, p.id)).rejects.toEqual(code("INTENT_CORRUPT"));
    expect(h.rpc.sent).toEqual([]);
    await rewrite("90000000", "50000000");
    expect((await e.submit(user, p.id)).state).toBe("CONFIRMED");
  });
});

describe("state machine", () => {
  const path: Record<IntentState, IntentState[]> = {
    DRAFT: [], QUOTED: ["QUOTED"], AWAITING_SIGNATURE: ["QUOTED", "AWAITING_SIGNATURE"], SIGNED: ["QUOTED", "AWAITING_SIGNATURE", "SIGNED"],
    SUBMITTED: ["QUOTED", "AWAITING_SIGNATURE", "SIGNED", "SUBMITTED"], UNKNOWN: ["QUOTED", "AWAITING_SIGNATURE", "SIGNED", "SUBMITTED", "UNKNOWN"],
    CONFIRMED: ["QUOTED", "AWAITING_SIGNATURE", "SIGNED", "SUBMITTED", "CONFIRMED"], FAILED: ["QUOTED", "AWAITING_SIGNATURE", "SIGNED", "FAILED"],
    EXPIRED: ["QUOTED", "AWAITING_SIGNATURE", "EXPIRED"], CANCELLED: ["QUOTED", "AWAITING_SIGNATURE", "CANCELLED"],
  };
  const insert = (id: string, user: string, state = "DRAFT") => h.db.pool.query(
    "INSERT INTO payment_intents (id, user_id, network_id, idempotency_key, terms, terms_hash, effect_hash, state) VALUES ($1,$2,$3,$4,'{}',$1,$1,$5)",
    [id, user, hex("state machine network"), `sm-${id.slice(0, 20)}`, state]);
  const move = (id: string, to: IntentState, step = 1) => h.db.pool.query(
    `UPDATE payment_intents SET state = $2, version = version + $3,
       intent = COALESCE(intent, CASE WHEN $2 = 'QUOTED' THEN 'raw' END), intent_hash = COALESCE(intent_hash, CASE WHEN $2 = 'QUOTED' THEN $4 END),
       quote = COALESCE(quote, CASE WHEN $2 = 'QUOTED' THEN '{}'::jsonb END), expires_at = COALESCE(expires_at, CASE WHEN $2 = 'QUOTED' THEN now() END)
     WHERE id = $1`, [id, to, step, createHash("sha256").update(id).digest("hex")]);
  const receipt = (id: string) => h.db.pool.query(
    "INSERT INTO payment_receipts (intent_id, proof, tx_hash, ledger, network_fee_stroops, fee_asset_id, fee_atoms, transfers) VALUES ($1,'TRANSACTION',$2,1,0,'raw',0,'[]')", [id, hex(`tx ${id}`)]);

  it("allows exactly the listed transitions, one version at a time, in the database too", async () => {
    const user = await h.user();
    for (const from of INTENT_STATES) {
      for (const to of INTENT_STATES) {
        const id = createHash("sha256").update(`${from} ${to} ${randomUUID()}`).digest("hex");
        await insert(id, user);
        for (const state of path[from]) {
          if (state === "CONFIRMED") await receipt(id);
          await move(id, state);
        }
        if (to === "CONFIRMED" && from !== "CONFIRMED") await receipt(id);
        if (INTENT_TRANSITIONS[from].length) await expect(move(id, INTENT_TRANSITIONS[from][0]!, 2)).rejects.toThrow("illegal payment intent transition");
        const attempt = move(id, to);
        if (INTENT_TRANSITIONS[from].includes(to)) {
          await expect(attempt, `${from} to ${to}`).resolves.toMatchObject({ rowCount: 1 });
          expect((await h.history(id)).at(-1)).toBe(to);
        } else await expect(attempt, `${from} to ${to}`).rejects.toThrow("illegal payment intent transition");
      }
    }
  }, 60_000);

  it("keeps a closed intent as it is, and closes only one that has ended", async () => {
    const user = await h.user();
    const close = (id: string) => h.db.pool.query("UPDATE payment_intents SET closed_at = now() WHERE id = $1", [id]);
    const id = hex("closed");
    await insert(id, user);
    await move(id, "QUOTED");
    await move(id, "AWAITING_SIGNATURE");
    await expect(close(id)).rejects.toThrow("illegal payment intent transition");
    await move(id, "CANCELLED");
    await close(id);
    await receipt(id);
    await expect(move(id, "CONFIRMED")).rejects.toThrow("closed intent");
    expect(await h.history(id)).toEqual(["DRAFT", "QUOTED", "AWAITING_SIGNATURE", "CANCELLED"]);
  });

  it("never has a success without a receipt, and starts as a draft", async () => {
    const user = await h.user();
    const id = hex("no receipt");
    await expect(insert(id, user, "CANCELLED")).rejects.toThrow("starts as a draft");
    await insert(id, user);
    for (const state of path.SUBMITTED) await move(id, state);
    await expect(move(id, "CONFIRMED")).rejects.toThrow("no receipt");
  });
});

describe("outcomes", () => {
  it("leaves an unknown send unknown, sends nothing new and holds the fee until the ledger proves it", async () => {
    const e = h.engine();
    const user = await h.user();
    const p = await h.authorised(e, user);
    h.rpc.send = "DROP";
    expect(await e.submit(user, p.id)).toMatchObject({ state: "UNKNOWN", reason: "SEND_NO_RESPONSE" });
    h.rpc.send = "ACCEPT";
    for (let i = 0; i < 3; i++) {
      expect((await e.submit(user, p.id)).state).toBe("UNKNOWN");
      expect((await e.expire(p.id)).state).toBe("UNKNOWN");
      await e.recover();
    }
    await expect(e.cancel(user, p.id)).rejects.toEqual(code("INTENT_NOT_CANCELLABLE"));
    // The same payment is not asked for again, whatever the fee choice, and nothing else takes its sequence number.
    await expect(h.prepared(e, user)).rejects.toEqual(code("PRIOR_ATTEMPT_UNRESOLVED"));
    await expect(h.prepared(e, user, payment({ feeMode: "XLM" }))).rejects.toEqual(code("PRIOR_ATTEMPT_UNRESOLVED"));
    const other = await h.authorised(e, user, payment({ amountAtoms: "1000" }));
    await expect(e.submit(user, other.id)).rejects.toEqual(code("SEQUENCE_LANE_BUSY"));
    expect(h.rpc.sent).toHaveLength(1);
    expect(await readReservation(h.db.pool, p.id)).toMatchObject({ state: "HELD" });
    h.rpc.now += 200;
    expect(await e.refresh(p.id)).toMatchObject({ state: "EXPIRED", reason: "EXPIRED_NOT_INCLUDED" });
    expect(await readReservation(h.db.pool, p.id)).toMatchObject({ state: "SETTLED", actualStroops: 0n });
    expect(h.rpc.sent).toHaveLength(1);
  });

  it("stays unknown when the node no longer holds the ledgers that would prove it", async () => {
    const e = h.engine();
    const user = await h.user();
    const p = await h.authorised(e, user);
    h.rpc.send = "DROP";
    await e.submit(user, p.id);
    const oldest = h.rpc.oldestCloseTime;
    h.rpc.now += 100_000;
    h.rpc.oldestCloseTime = h.rpc.now - 10;
    expect((await e.refresh(p.id)).state).toBe("UNKNOWN");
    expect(await readReservation(h.db.pool, p.id)).toMatchObject({ state: "HELD" });
    h.rpc.oldestCloseTime = oldest;
    expect((await e.refresh(p.id)).state).toBe("EXPIRED");
  });

  it("finds a lost answer's transaction by its hash", async () => {
    const e = h.engine();
    const user = await h.user();
    const p = await h.authorised(e, user);
    h.rpc.send = "LOSE_RESPONSE";
    // Without events the receipt names no transaction: only our own stored hash leads to it.
    h.events(false);
    expect((await e.submit(user, p.id)).state).toBe("UNKNOWN");
    expect((await e.refresh(p.id)).state).toBe("CONFIRMED");
    expect(h.rpc.sent).toHaveLength(1);
  });

  it("is failed when the ledger says so, and the sponsor's cost counts against the budgets", async () => {
    const e = h.engine();
    const user = await h.user();
    const p = await h.authorised(e, user);
    h.rpc.outcome = "FAILED";
    expect((await e.submit(user, p.id)).state).toBe("FAILED");
    expect(await readReservation(h.db.pool, p.id)).toMatchObject({ state: "SETTLED", actualStroops: 3000n });
    expect(await usage(user)).toEqual({ feeStroops: 3000n, operations: 1 });
  });

  it("is failed without a send when the final simulation refuses", async () => {
    const e = h.engine();
    const user = await h.user();
    const p = await h.authorised(e, user);
    h.rpc.simulationError = "HostError: Error(Contract, #3)";
    expect(await e.submit(user, p.id)).toMatchObject({ state: "FAILED", reason: "SIMULATION_FAILED" });
    expect(h.rpc.sent).toEqual([]);
    // Nothing was spent, and the attempt still counts against the day.
    expect(await usage(user)).toEqual({ feeStroops: 0n, operations: 1 });
  });

  it("is never a success when the effects differ or cannot be read", async () => {
    const e = h.engine();
    const user = await h.user();
    const p = await h.authorised(e, user);
    h.lie(() => { throw new Error("FIXTURE events unavailable"); });
    expect((await e.submit(user, p.id)).state).toBe("SUBMITTED");
    h.lie((real) => ({ ...real, transfers: real.transfers.slice(1) }));
    expect(await e.refresh(p.id)).toMatchObject({ state: "UNKNOWN", reason: "EFFECT_MISMATCH" });
    expect(await readReservation(h.db.pool, p.id)).toMatchObject({ state: "HELD" });
    expect((await h.db.pool.query("SELECT 1 FROM payment_receipts WHERE intent_id = $1", [p.id])).rowCount).toBe(0);
    h.lie(null);
    expect((await e.refresh(p.id)).state).toBe("CONFIRMED");
    expect(h.rpc.sent).toHaveLength(1);
  });
});

describe("an earlier signature", () => {
  it("that was asked for and cancelled keeps the same payment waiting until the ledger has passed its last one", async () => {
    const e = h.engine();
    const user = await h.user();
    const first = await h.prepared(e, user);
    await e.cancel(user, first.id);
    await expect(h.prepared(e, user)).rejects.toEqual(code("PRIOR_ATTEMPT_UNRESOLVED"));
    // The clock alone says nothing about which ledgers an entry is still good for.
    h.rpc.now += 121;
    await expect(h.prepared(e, user)).rejects.toEqual(code("PRIOR_ATTEMPT_UNRESOLVED"));
    h.rpc.ledger = first.request.signatureExpirationLedger + 1;
    expect((await h.authorised(e, user)).id).not.toBe(first.id);
  });

  it.each([["refused before sending", "SIMULATION"], ["expired unsent", "EXPIRY"]])(
    "that somebody else already sent is never left called failed, when ours is %s", async (_n, how) => {
      const e = h.engine();
      const user = await h.user();
      const p = await h.authorised(e, user);
      expect(h.rpc.anyoneSubmits(p.signed).status).toBe("SUCCESS");
      if (how === "EXPIRY") h.rpc.now += 121;
      else h.rpc.simulationError = "HostError: Error(Contract, #4)";
      const view = how === "EXPIRY" ? await e.expire(p.id) : await e.submit(user, p.id);
      expect(view).toMatchObject({ state: "CONFIRMED", closed: true });
      expect(h.rpc.sent).toEqual([]);
    });

  it("is not asked for when the sponsor's bid is above what the quote covers, and no cap may exceed the contract's", async () => {
    const user = await h.user();
    h.rpc.minResourceFee = "200000";
    await expect(h.prepared(h.engine(), user)).rejects.toEqual(code("FEE_BELOW_BID"));
    expect(() => h.engine({ fees: feeConfig({ usdc: { floorAtoms: 1n, capAtoms: 10_000_001n } }) })).toThrow("FEE_CAP_ABOVE_CONTRACT");
  });
});

describe("crash", () => {
  it.each(["after_reserve", "after_authorise", "before_sign", "after_persist", "after_send", "after_confirm", "before_sync"] as EngineCheckpoint[])(
    "at %s resumes to one send, one fee and one settlement", async (point) => {
      let armed = true;
      const dying = h.engine({ checkpoint: (at) => { if (armed && at === point) { armed = false; throw new Error(`FIXTURE process died ${at}`); } } });
      const user = await h.user();
      const draft = await dying.create(user, `crash-${point}`, clean(payment()));
      h.record((await dying.quote(user, draft.id)).intent!);
      const run = async (e: typeof dying) => {
        const view = await e.get(user, draft.id);
        if (view.state === "QUOTED" || view.state === "AWAITING_SIGNATURE") {
          const request = await e.requestSignature(user, draft.id);
          await e.authorise(user, draft.id, request.entries.map((x) => sign(x)));
        }
        return e.submit(user, draft.id);
      };
      await run(dying).catch(() => {});
      expect(armed).toBe(false);
      if (point === "after_reserve") expect(await readReservation(h.db.pool, draft.id)).toBeNull();
      const restarted = h.engine();
      await restarted.recover();
      expect((await run(restarted)).state).toBe("CONFIRMED");
      expect(h.rpc.sent).toHaveLength(1);
      expect(await usage(user)).toEqual({ feeStroops: 3000n, operations: 1 });
      const { rows } = await h.db.pool.query("SELECT entry, stroops::text FROM sponsor_budget_entries WHERE reference = $1 ORDER BY id", [draft.id]);
      expect(rows).toEqual([{ entry: "RESERVE", stroops: "120000" }, { entry: "RELEASE", stroops: "120000" }, { entry: "SPEND", stroops: "3000" }]);
    });
});

describe("a fee quote that has gone stale", () => {
  const moved = () => { h.prices(() => [{ usdcAtomsPerXlm: 9_000_000n, observedAt: h.rpc.now, source: "fixture-a" }, { usdcAtomsPerXlm: 9_000_000n, observedAt: h.rpc.now, source: "fixture-b" }]); };

  it("is charged as it was approved when the rate moves afterwards, and the approved entries go out unaltered", async () => {
    const carried: string[][] = [];
    const real = h.rpc.client();
    const e = h.engine({ client: { ...real, rpc: async () => {
      const port = await real.rpc();
      return { ...port, sendTransaction: async (tx: Transaction) => {
        carried.push((tx.operations[0] as { auth: xdr.SorobanAuthorizationEntry[] }).auth.map((a) => a.toXdr("base64")));
        return port.sendTransaction(tx);
      } };
    } } });
    const user = await h.user();
    const draft = await e.create(user, "moved-rate-1", clean(payment()));
    const quoted = await e.quote(user, draft.id);
    h.record(quoted.intent!);
    moved();
    const signed = (await e.requestSignature(user, draft.id)).entries.map((x) => sign(x));
    await e.authorise(user, draft.id, signed);
    h.rpc.now += 60;
    const view = await e.submit(user, draft.id);
    expect(view.state).toBe("CONFIRMED");
    expect(view.quote!.atoms).toBe(quoted.quote!.atoms);
    // Two transfers and no other: the amount, and the fee the member approved.
    expect(h.rpc.ran.get(view.txHash!)!.transfers.map((t) => t.atoms)).toEqual([view.terms.amountAtoms, quoted.quote!.atoms]);
    expect(carried).toEqual([signed]);
    expect(h.rpc.sent).toEqual([view.txHash]);
    expect(await usage(user)).toEqual({ feeStroops: 3000n, operations: 1 });
  });

  it("is not sent, and costs nothing, when the network's price rises past what it covered", async () => {
    const e = h.engine();
    const user = await h.user();
    const before = await availableBudget(h.db.pool, NETWORK_ID);
    const p = await h.authorised(e, user);
    h.rpc.minResourceFee = "200000";
    expect((await e.submit(user, p.id)).state).toBe("FAILED");
    h.rpc.minResourceFee = "5000";
    expect((await e.submit(user, p.id)).state).toBe("FAILED");
    expect(h.rpc.sent).toEqual([]);
    expect((await usage(user)).feeStroops).toBe(0n);
    expect(await availableBudget(h.db.pool, NETWORK_ID)).toBe(before);
  });
});

describe("the rent a passkey check may add", () => {
  /** The member's account as the node holds it: one rule with one signer, each with this much of its life left. */
  function holding(left: number, signed: string) {
    const real = h.rpc.client();
    const u32 = (n: number) => xdr.ScVal.scvU32(n);
    const sym = (name: string) => xdr.ScVal.scvSymbol(name);
    const instance = xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32)),
      storage: [new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([sym("NextId")]), val: u32(1) })],
    }));
    const rule = xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: sym("signer_ids"), val: xdr.ScVal.scvVec([u32(0)]) })]);
    const extended: string[][] = [];
    const client = { ...real, rpc: async () => {
      const port = await real.rpc();
      return {
        ...port,
        getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({ latestLedger: h.rpc.ledger, entries: keys.flatMap((key) => {
          if (key.type !== "contractData") return [];
          const data = key.contractData.key;
          const name = data.type === "scvVec" ? String(scValToNative(data.vec![0]!)) : "instance";
          const val = name === "instance" ? instance : name === "ContextRuleData" ? rule : u32(0);
          return [{ key, val: { type: "contractData", contractData: { val } }, liveUntilLedgerSeq: h.rpc.ledger + left }];
        }) }),
        simulateTransaction: async (tx: Transaction, resources: undefined, mode: "record" | "enforce") => {
          if (tx.operations[0]!.type === "extendFootprintTtl") {
            const { v1 } = tx.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData: { resources: { footprint: { readOnly: { contractData: { key: { vec: xdr.ScVal[] } } }[] } } } } } } };
            extended.push(v1.tx.ext.sorobanData.resources.footprint.readOnly.map((k) => String(scValToNative(k.contractData.key.vec[0]!))));
          }
          const answer = await port.simulateTransaction(tx, resources, mode);
          return mode === "enforce" ? { ...answer, minResourceFee: signed } : answer;
        },
      };
    } } as unknown as ReturnType<typeof h.rpc.client>;
    return { client, extended };
  }

  it("is quoted from the node's own figure for extending the signer's entries, and covers the signed check", async () => {
    h.rpc.rentFee = "200000";
    const { client, extended } = holding(120_000, "205000");
    const e = h.engine({ client, fees: feeConfig({ simulated: true }) });
    const user = await h.user();
    const p = await h.prepared(e, user);
    const { quote } = await e.get(user, p.id);
    // What was simulated, the inclusion fee and the rent, with the margin.
    expect(quote!.costStroops).toBe("247200");
    expect(extended).toEqual([["ContextRuleData", "SignerData"]]);
    expect((await e.authorise(user, p.id, p.signed)).state).toBe("SIGNED");
    h.rpc.rentFee = "0";
  });

  it("is not asked for entries that were just extended, and a check that still costs more ends unsent", async () => {
    h.rpc.rentFee = "200000";
    const { client, extended } = holding(518_400, "205000");
    const e = h.engine({ client, fees: feeConfig({ simulated: true }) });
    const user = await h.user();
    const p = await h.prepared(e, user);
    expect((await e.get(user, p.id)).quote!.costStroops).toBe("120000");
    expect(extended).toEqual([]);
    await expect(e.authorise(user, p.id, p.signed)).rejects.toEqual(expect.objectContaining({ detail: { field: "FEE_ROSE" } }));
    expect(h.rpc.sent).toEqual([]);
    h.rpc.rentFee = "0";
  });
});

describe("a send confirmed by the router's receipt before its hash was found", () => {
  it("still counts what the ledger charged, not everything that was held", async () => {
    const real = h.rpc.client();
    let misses = 0;
    const client = { ...real, rpc: async () => {
      const port = await real.rpc();
      return { ...port, getTransaction: async (hash: string) => (misses-- > 0 ? { status: "NOT_FOUND" } as never : port.getTransaction(hash)) };
    } } as unknown as ReturnType<typeof h.rpc.client>;
    let dead = false;
    const dying = h.engine({ checkpoint: (at) => { if (dead || at === "after_send") { dead = true; throw new Error("FIXTURE process died"); } } });
    const user = await h.user();
    const p = await h.authorised(dying, user);
    await expect(dying.submit(user, p.id)).rejects.toThrow("FIXTURE");
    expect(h.rpc.sent).toHaveLength(1);
    misses = 1;
    expect((await h.engine({ client }).refresh(p.id)).state).toBe("CONFIRMED");
    expect(await readReservation(h.db.pool, p.id)).toMatchObject({ state: "SETTLED", actualStroops: 3000n });
    expect(await usage(user)).toEqual({ feeStroops: 3000n, operations: 1 });
  });
});

describe("a node that does not answer during a send", () => {
  /** The fixture node with the named calls failing while `down` holds them. */
  function flaky(onSend: string[] = []) {
    const real = h.rpc.client();
    const down = new Set<string>();
    let sending = onSend;
    const client = { ...real, rpc: async () => {
      const port = await real.rpc() as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
      return Object.fromEntries(Object.entries(port).map(([name, call]) => [name, async (...args: unknown[]) => {
        if (down.has(name)) throw new Error("FIXTURE node unreachable");
        try {
          return await call(...args);
        } finally {
          if (name === "sendTransaction") {
            for (const gone of sending) down.add(gone);
            sending = [];
          }
        }
      }]));
    } } as unknown as ReturnType<typeof h.rpc.client>;
    return { client, down };
  }

  it.each(["getAccount", "simulateTransaction", "getLatestLedger"])("before anything is sent (%s) says so, charges nothing, and the next try pays", async (call) => {
    const { client, down } = flaky();
    const e = h.engine({ client });
    const user = await h.user();
    const p = await h.authorised(e, user);
    down.add(call);
    await expect(e.submit(user, p.id)).rejects.toEqual(expect.objectContaining({ code: expect.stringMatching(/^(READ_UNAVAILABLE|LEDGER_UNREADABLE)$/) }));
    expect(h.rpc.sent).toEqual([]);
    expect((await e.get(user, p.id)).state).toBe("SIGNED");
    expect(await readReservation(h.db.pool, p.id)).toMatchObject({ state: "HELD" });
    expect((await h.db.pool.query("SELECT 1 FROM sponsor_budget_entries WHERE reference = $1 AND entry = 'SPEND'", [p.id])).rowCount).toBe(0);
    down.clear();
    expect((await e.submit(user, p.id)).state).toBe("CONFIRMED");
    expect(h.rpc.sent).toHaveLength(1);
  });

  it.each([["the answer to the send is lost", "LOSE_RESPONSE"], ["the send is taken and nothing can be read after", "ACCEPT"]] as const)(
    "after %s is answered with where it stands, as often as asked, and nothing is sent again", async (_n, send) => {
      // From the send on, neither the transaction nor the router's receipt can be read.
      const { client, down } = flaky(["getTransaction", "getEvents"]);
      const gone = async (): Promise<never> => { throw new Error("FIXTURE node unreachable"); };
      const e = h.engine({ client, receipts: { observe: gone, lookup: gone } });
      const user = await h.user();
      const p = await h.authorised(e, user);
      h.rpc.send = send;
      for (let i = 0; i < 3; i++) expect(["SUBMITTED", "UNKNOWN"]).toContain((await e.submit(user, p.id)).state);
      if (send === "LOSE_RESPONSE") expect((await e.get(user, p.id)).state).toBe("UNKNOWN");
      expect(h.rpc.sent).toHaveLength(1);
      expect(await readReservation(h.db.pool, p.id)).toMatchObject({ state: "HELD" });
      down.clear();
      // The node answers again: the same send is found, without another.
      expect((await h.engine().submit(user, p.id)).state).toBe("CONFIRMED");
      expect(h.rpc.sent).toHaveLength(1);
    });
});

describe("concurrency and expiry", () => {
  it("sends once however many submit at once, from two processes", async () => {
    const second = createPool(`${h.db.url}?application_name=second`);
    try {
      const [a, b] = [h.engine(), h.engine({ pool: second })];
      const user = await h.user();
      const p = await h.authorised(a, user);
      const all = await Promise.allSettled([a, b, a, b, a, b].map((e) => e.submit(user, p.id)));
      expect(all.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
      expect((await a.get(user, p.id)).state).toBe("CONFIRMED");
      expect(h.rpc.sent).toHaveLength(1);
      expect(await usage(user)).toEqual({ feeStroops: 3000n, operations: 1 });
    } finally {
      await second.end();
    }
  });

  it("holds the fee once however many ask to sign, and accepts one approval", async () => {
    const e = h.engine();
    const user = await h.user();
    const draft = await e.create(user, "many-asks-1", clean(payment()));
    h.record((await e.quote(user, draft.id)).intent!);
    const requests = await Promise.all(Array.from({ length: 5 }, () => e.requestSignature(user, draft.id)));
    expect(new Set(requests.map((r) => r.entries.join())).size).toBe(1);
    expect((await usage(user)).operations).toBe(1);
    const signed = requests[0]!.entries.map((x) => sign(x));
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => e.authorise(user, draft.id, signed)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("asks for only one of two identical payments made at once", async () => {
    const e = h.engine();
    const user = await h.user();
    const ids = [];
    for (const key of ["twin-key-1", "twin-key-2"]) {
      const draft = await e.create(user, key, clean(payment()));
      h.record((await e.quote(user, draft.id)).intent!);
      ids.push(draft.id);
    }
    // Both simulations record the first intent's ID, so the second is compared with its own answer in turn.
    const results = [];
    for (const id of ids) {
      h.record((await e.get(user, id)).intent!);
      results.push(await e.requestSignature(user, id).then(() => "asked", (error: { code: string }) => error.code));
    }
    expect(results).toEqual(["asked", "PRIOR_ATTEMPT_UNRESOLVED"]);
    expect((await usage(user)).operations).toBe(1);
  });

  it("lets only one of cancel and approve win", async () => {
    const e = h.engine();
    for (let i = 0; i < 4; i++) {
      const user = await h.user();
      const p = await h.prepared(e, user);
      const [cancel, approve] = await Promise.allSettled([e.cancel(user, p.id), e.authorise(user, p.id, p.signed)]);
      expect([cancel.status, approve.status].filter((s) => s === "fulfilled")).toHaveLength(1);
      expect((await e.get(user, p.id)).state).toBe(cancel.status === "fulfilled" ? "CANCELLED" : "SIGNED");
      h.rpc.now += 200;
      await e.recover();
    }
  });

  it("expires what was never sent and returns the reservation", async () => {
    const e = h.engine();
    const user = await h.user();
    const quoted = await e.create(user, "expire-quoted-1", clean(payment()));
    await e.quote(user, quoted.id);
    const asked = await h.prepared(e, user, payment({ amountAtoms: "1001" }));
    const signed = await h.authorised(e, user, payment({ amountAtoms: "1002" }));
    h.rpc.now += 121;
    for (const id of [quoted.id, asked.id, signed.id]) expect((await e.expire(id)).state).toBe("EXPIRED");
    expect((await e.submit(user, signed.id)).state).toBe("EXPIRED");
    await expect(e.authorise(user, asked.id, asked.signed)).rejects.toEqual(code("INTENT_STATE"));
    expect(await usage(user)).toEqual({ feeStroops: 0n, operations: 0 });
    expect(h.rpc.sent).toEqual([]);
  });

  it("expiring while the send is being prepared stops the send", async () => {
    const e = h.engine();
    const user = await h.user();
    const p = await h.authorised(e, user);
    const gate = h.rpc.hold("simulate");
    const submitting = e.submit(user, p.id);
    await gate.arrived;
    h.rpc.now += 121;
    expect((await h.engine().expire(p.id)).state).toBe("EXPIRED");
    gate.release();
    expect((await submitting).state).toBe("EXPIRED");
    expect(h.rpc.sent).toEqual([]);
    expect(await readReservation(h.db.pool, p.id)).toMatchObject({ state: "SETTLED", actualStroops: 0n });
  });

  it("expiring while the send is on its way does not end the intent ahead of the ledger", async () => {
    const e = h.engine();
    const user = await h.user();
    const p = await h.authorised(e, user);
    const gate = h.rpc.hold("send");
    const submitting = e.submit(user, p.id);
    await gate.arrived;
    h.rpc.now += 110;
    const expiring = h.engine().expire(p.id);
    gate.release();
    await Promise.all([submitting, expiring]);
    expect((await e.get(user, p.id)).state).toBe("CONFIRMED");
    expect(h.rpc.sent).toHaveLength(1);
  });
});

describe("budgets", () => {
  /** The fixture answers one recording at a time, so each call gets a client that records its own intent. */
  const recordedFor = (intent: PaymentIntent) => {
    const own = Object.assign(Object.create(Object.getPrototypeOf(h.rpc)) as typeof h.rpc, h.rpc, { gates: {} });
    own.recorded = toExpectedAuth(fixtureRouter.describe(intent)).map((a) => addressEntry(a.address, a.invocation));
    return own.client();
  };
  async function asks(over: Parameters<Harness["engine"]>[0], users: string[]) {
    const e = h.engine(over);
    const ready: { user: string; id: string; intent: PaymentIntent }[] = [];
    for (const [i, user] of users.entries()) {
      const draft = await e.create(user, `budget-${randomUUID()}`, clean(payment({ amountAtoms: String(2000 + i) })));
      ready.push({ user, id: draft.id, intent: (await e.quote(user, draft.id)).intent! });
    }
    const results = await Promise.allSettled(ready.map(({ user, id, intent }) => h.engine({ ...over, client: recordedFor(intent) }).requestSignature(user, id)));
    return { ready, results };
  }
  const fulfilled = (results: PromiseSettledResult<unknown>[]) => results.filter((r) => r.status === "fulfilled").length;
  const failures = (results: PromiseSettledResult<unknown>[]) => [...new Set(results.flatMap((r) => (r.status === "rejected" ? [(r.reason as { code: string }).code] : [])))];
  const fresh = () => h.db.pool.query("DELETE FROM sponsor_usage WHERE scope_id LIKE 'payment%'");

  it.each([
    ["person", { perPerson: limit(3), perRoute: limit(), perDay: limit() }, true],
    ["route", { perPerson: limit(), perRoute: limit(1000, 360_000n), perDay: limit() }, false],
    ["day", { perPerson: limit(), perRoute: limit(), perDay: limit(3) }, false],
  ])("per %s hold under a race", async (_name, budgets, onePerson) => {
    await fresh();
    const shared = await h.user();
    const users = onePerson ? Array.from({ length: 8 }, () => shared) : await Promise.all(Array.from({ length: 8 }, () => h.user()));
    const { ready, results } = await asks({ budgets }, users);
    expect(fulfilled(results)).toBe(3);
    expect(failures(results)).toEqual(["SPONSOR_QUOTA_EXCEEDED"]);
    expect((await Promise.all(ready.map((r) => readReservation(h.db.pool, r.id)))).filter(Boolean)).toHaveLength(3);
    const states = await Promise.all(ready.map(async (r) => (await h.engine().get(r.user, r.id)).state));
    expect(states.filter((s) => s === "QUOTED")).toHaveLength(5);
    h.rpc.now += 200;
    await h.engine().recover();
  });

  it("never exceed what was granted, and never touch another pool", async () => {
    await fresh();
    const left = await availableBudget(h.db.pool, NETWORK_ID);
    // All but the price of two payments is taken away.
    await h.db.pool.query("INSERT INTO sponsor_budget_entries (budget, network_id, entry, stroops, reference) VALUES ('payments',$1,'RESERVE',$2,'fixture-drain')", [NETWORK_ID, (left - 240_000n).toString()]);
    const users = await Promise.all(Array.from({ length: 6 }, () => h.user()));
    const { results } = await asks({}, users);
    expect(fulfilled(results)).toBe(2);
    expect(failures(results)).toEqual(["SPONSOR_BUDGET_EXHAUSTED"]);
    expect(await availableBudget(h.db.pool, NETWORK_ID)).toBe(0n);
    expect((await h.db.pool.query("SELECT scope_id FROM sponsor_usage WHERE scope_id NOT LIKE 'payment%'")).rows).toEqual([]);
    await expect(h.db.pool.query("INSERT INTO payment_reservations (intent_id, budget, stroops, quota, state) SELECT id, 'exit', 1, '{}', 'HELD' FROM payment_intents LIMIT 1")).rejects.toThrow("check");
    await creditBudget(h.db.pool, NETWORK_ID, 100_000_000n, "fixture-top-up");
  });
});

describe("migration 0020", () => {
  it("adds only new objects to a database at the previous schema and leaves its rows as they were", async () => {
    const all = fileURLToPath(new URL("../../../infra/migrations/", import.meta.url));
    const old = mkdtempSync(join(tmpdir(), "old-schema-"));
    for (const file of readdirSync(all).filter((f) => f < "0020")) cpSync(join(all, file), join(old, file));
    // Up to this migration and no further: later ones have their own tests.
    const upTo = mkdtempSync(join(tmpdir(), "up-to-0020-"));
    for (const file of readdirSync(all).filter((f) => f < "0021")) cpSync(join(all, file), join(upTo, file));
    const admin = new URL(h.db.url);
    const name = `sync_test_old_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const run = async (sql: string) => {
      const client = new pg.Client({ connectionString: admin.href });
      await client.connect();
      try { await client.query(sql); } finally { await client.end(); }
    };
    await run(`CREATE DATABASE ${name}`);
    const url = new URL(admin);
    url.pathname = `/${name}`;
    const pool = createPool(url.href);
    try {
      await migrate(pool, `${old}/`);
      const user = randomUUID();
      await pool.query("INSERT INTO users (id, display_name, smart_account, network_id) VALUES ($1,'old',$2,$3)", [user, contractAt("old"), NETWORK_ID]);
      await pool.query("INSERT INTO executions (id, action_key, kind, state, expected) VALUES ($1,'old','SPONSORED','UNKNOWN','{}')", [randomUUID()]);
      await pool.query("INSERT INTO sponsor_usage (scope_kind, scope_id, day, fee_stroops, operations) VALUES ('GLOBAL','safety','2026-01-01',5,1)");
      const shape = async () => (await pool.query("SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name NOT LIKE 'payment\\_%' AND table_name <> 'completed_entry_approvals' ORDER BY 1,2")).rows;
      const data = async () => (await pool.query("SELECT (SELECT json_agg(u) FROM users u) AS u, (SELECT json_agg(e) FROM executions e) AS e, (SELECT json_agg(s) FROM sponsor_usage s) AS s")).rows;
      const [shapeBefore, dataBefore] = [await shape(), await data()];
      expect(await migrate(pool, `${upTo}/`)).toEqual(["0020_payment_intents.sql"]);
      expect(await shape()).toEqual(shapeBefore);
      expect(await data()).toEqual(dataBefore);
    } finally {
      await pool.end();
      await run(`DROP DATABASE ${name} WITH (FORCE)`);
      rmSync(old, { recursive: true, force: true });
      rmSync(upTo, { recursive: true, force: true });
    }
  }, 60_000);
});
