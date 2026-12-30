/**
 * After an attempt that failed, was refused, expired or was abandoned, a retry never lets the old and the new approval
 * both take effect. Local Postgres, EMULATOR passkeys and a FIXTURE ledger that follows the host's nonce rule.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { nativeToScVal, xdr, Address } from "@stellar/stellar-sdk";
import { credentialsOf, type Invocation } from "@sync-stellar/chain-stellar";
import { temporaryDatabase } from "../../ledger/test/db.ts";
import { acknowledgeEarlier, createApprovals, createIdentityService, keyData, listCredentials, TESTNET_SMART_ACCOUNT, type Approval } from "../src/index.ts";
import { fixtureAddress, HostLedger } from "./host-ledger.ts";
import { SoftwareAuthenticator } from "./software-authenticator.ts";

const origin = "http://localhost:3000";
const relyingParty = { rpId: "localhost", rpName: "Sync", origins: [origin] };
const vault = fixtureAddress("vault");
const otherVault = fixtureAddress("other vault");
const mandate = fixtureAddress("mandate");
const host = new HostLedger();
let db: Awaited<ReturnType<typeof temporaryDatabase>>;

beforeAll(async () => { db = await temporaryDatabase(); }, 60_000);
afterAll(async () => { await db.drop(); }, 60_000);
beforeEach(() => { host.ledger += 2000; host.effects.length = 0; host.sub = []; host.events = "OK"; host.oldestLedger = 1; host.readLag = 0; host.ahead = 0; });

async function member() {
  const client = host.client();
  const identity = createIdentityService({ pool: db.pool, client, ...TESTNET_SMART_ACCOUNT, relyingParty, allowEmulator: true });
  const device = new SoftwareAuthenticator();
  const { challengeId, publicKey } = await identity.challenge({ purpose: "REGISTER", displayName: "fixture" }, origin);
  const session = await identity.verify({ challengeId, credential: { type: "REGISTRATION", ...device.register(publicKey) } }, origin);
  const userId = session.user.id;
  const credential = (await listCredentials(db.pool, userId))[0]!;
  const account = fixtureAddress(userId.slice(0, 8));
  await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [userId, account]);
  host.rules = [{ id: 0, verifier: TESTNET_SMART_ACCOUNT.webauthnVerifier, keyData: keyData(credential) }];
  const rules = host.rules;
  /** A new one each time, as after a restart or on another server: nothing is kept in memory. */
  const approvals = () => createApprovals({ pool: db.pool, client, ...TESTNET_SMART_ACCOUNT, relyingParty, ledgerClock: host.clock, sponsorAddress: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF" });
  const prepare = (call: Call) => {
    host.rules = rules;
    host.sub = call.sub ?? [];
    return approvals().prepareAny({ userId, credentialId: credential.credentialId, contract: call.contract === "account" ? account : call.contract, fn: call.fn, args: call.args(account), sub: call.sub ?? [] }, origin);
  };
  const sign = async (approval: Approval) => (await approvals().complete(
    approval, device.get(credential.credentialId, Buffer.from(approval.authDigest, "hex").toString("base64url")), { userId, origin })).auth[0];
  /** The execution this server would hold for an approval it sent, in the state it ended in. */
  const sent = async (approval: Approval, state: "CONFIRMED" | "FAILED" | "UNKNOWN", txHash: string | null = null) => {
    await db.pool.query("INSERT INTO executions (id, action_key, kind, state, tx_hash, expected) VALUES ($1, $2, 'SPONSORED', $3, $4, '{}')",
      [randomUUID(), `sponsor:${userId}:${approval.challengeId}`, state, txHash]);
  };
  const acknowledge = (error: unknown) => acknowledgeEarlier(db.pool, userId, (error as { detail: { field: string } }).detail.field);
  return { userId, account, prepare, sign, sent, acknowledge, approve: async (call: Call) => sign(await prepare(call)) };
}

interface Call { contract: string; fn: string; args: (account: string) => xdr.ScVal[]; sub?: Invocation[] }
const address = (a: string) => nativeToScVal(Address.fromString(a));
const i128 = (v: number) => nativeToScVal(BigInt(v), { type: "i128" });
const u64 = (v: number) => nativeToScVal(BigInt(v), { type: "u64" });
const call = (contract: string, fn: string, ...rest: xdr.ScVal[]): Call => ({ contract, fn, args: (a) => [address(a), ...rest] });
const deposit = (amount: number, at = vault) => call(at, "deposit", i128(amount));
const repay = (amount: number) => call(vault, "repay_debt", address(fixtureAddress("pool")), i128(amount));

/** Every flow a member signs, as a first try and the retry that differs from it. */
const FLOWS: [string, Call, Call][] = [
  ["deposit", deposit(100), deposit(60)],
  ["repay from wallet", repay(100), repay(60)],
  ["redeem request", call(vault, "request_redeem", i128(10), u64(1)), call(vault, "request_redeem", i128(10), u64(2))],
  ["in-kind redeem", call(vault, "redeem_in_kind", i128(10)), call(vault, "redeem_in_kind", i128(5))],
  ["redeem cancel", call(vault, "cancel_redeem", u64(1)), call(vault, "cancel_redeem", u64(1))],
  ["unwind consent", call(vault, "unwind_for_exit", u64(1), address(fixtureAddress("pool"))), call(vault, "unwind_for_exit", u64(1), address(fixtureAddress("pool")))],
  ["passkey add", { contract: "account", fn: "add_context_rule", args: () => [i128(1)] }, { contract: "account", fn: "add_context_rule", args: () => [i128(2)] }],
  ["passkey removal", { contract: "account", fn: "remove_context_rule", args: () => [nativeToScVal(1, { type: "u32" })] }, { contract: "account", fn: "remove_context_rule", args: () => [nativeToScVal(1, { type: "u32" })] }],
  ["mandate proposal", call(mandate, "propose", i128(1)), call(mandate, "propose", i128(2))],
  ["mandate approval", call(mandate, "approve", i128(1)), call(mandate, "approve", i128(1))],
  ["pause", call(mandate, "pause"), call(mandate, "pause")],
  ["agent revoke", call(mandate, "revoke_agent"), call(mandate, "revoke_agent")],
  ["register intent", call(vault, "register_intent", i128(1)), call(vault, "register_intent", i128(2))],
  ["cancel intent", call(vault, "cancel_intent", u64(1)), call(vault, "cancel_intent", u64(1))],
];

const nonceOf = (signed: string) => credentialsOf(xdr.SorobanAuthorizationEntry.fromXdr(signed, "base64"))!;

describe("a retry after an attempt that did nothing", () => {
  it.each(FLOWS)("%s: at most one of the old and new approval ever takes effect", async (_name, first, second) => {
    for (const oldFirst of [true, false]) {
      host.effects.length = 0;
      const m = await member();
      const old = await m.approve(first);
      expect(host.submit(old, "FAILS")).toBe("FAILED");
      host.ledger += 3;
      const retry = await m.approve(second);
      for (const signed of oldFirst ? [old, retry] : [retry, old]) host.submit(signed);
      expect(host.effects).toHaveLength(1);
      host.ledger += 1000;
      expect([host.submit(old), host.submit(retry)]).toEqual(["EXPIRED", "EXPIRED"]);
    }
  });

  it("holds when the earlier approval was never signed, or only signed later (abandoned, two tabs)", async () => {
    const m = await member();
    const tabA = await m.prepare(deposit(100));
    const tabB = await m.prepare(deposit(60));
    const [a, b] = [await m.sign(tabA), await m.sign(tabB)];
    expect([host.submit(a), host.submit(b)]).toEqual(["TOOK_EFFECT", "NONCE_USED"]);
  });

  it("holds for two prepared at the same moment", async () => {
    const m = await member();
    const [x, y] = await Promise.all([m.prepare(deposit(100)), m.prepare(deposit(60))]);
    expect(nonceOf(x.unsignedEntry)).toMatchObject({ nonce: nonceOf(y.unsignedEntry).nonce, signatureExpirationLedger: x.signatureExpirationLedger });
    expect(y.signatureExpirationLedger).toBe(x.signatureExpirationLedger);
  });

  it("answers the very same call asked from several tabs at the same instant", async () => {
    // A slow write, as on a busy database, so that the others arrive while the first is still storing its challenge.
    await db.pool.query(`CREATE FUNCTION fixture_slow() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(0.1); RETURN NEW; END';
      CREATE TRIGGER fixture_slow BEFORE INSERT ON challenges FOR EACH ROW WHEN (NEW.purpose = 'TX') EXECUTE FUNCTION fixture_slow()`);
    onTestFinished(async () => { await db.pool.query("DROP FUNCTION fixture_slow() CASCADE"); });
    for (let round = 0; round < 2; round++) {
      host.effects.length = 0;
      const m = await member();
      const tabs = await Promise.all(Array.from({ length: 6 }, () => m.prepare(call(mandate, "pause"))));
      expect(new Set(tabs.map((t) => t.authDigest)).size).toBe(1);
      const signed = [];
      for (const tab of tabs) signed.push(await m.sign(tab));
      expect(signed.map((s) => host.submit(s))).toEqual(["TOOK_EFFECT", ...Array<string>(5).fill("NONCE_USED")]);
    }
  });

  it("can ask for the very same call again, and whichever is signed, it takes effect once", async () => {
    const m = await member();
    const first = await m.prepare(call(mandate, "pause"));
    const second = await m.prepare(call(mandate, "pause"));
    expect(second.authDigest).toBe(first.authDigest);
    const [one, two] = [await m.sign(second), await m.sign(first)];
    expect([host.submit(one), host.submit(two)]).toEqual(["TOOK_EFFECT", "NONCE_USED"]);
    // Each request is still good for one signature only.
    await expect(m.sign(first)).rejects.toMatchObject({ detail: { reason: "CHALLENGE_REUSED" } });
  });
});

describe("what is not held together", () => {
  it("leaves first attempts exactly as they were: the simulation's nonce and the usual lifetime", async () => {
    const m = await member();
    const approval = await m.prepare(deposit(100));
    expect(approval.signatureExpirationLedger).toBe(host.ledger + 120 / 5 + 12);
    expect(new Date(approval.expiresAt).getTime() - Date.now()).toBeGreaterThan(110_000);
  });

  it("gives a new nonce after one that took effect, so the next operation is not stopped", async () => {
    const m = await member();
    const first = await m.prepare(deposit(100));
    expect(host.submit(await m.sign(first))).toBe("TOOK_EFFECT");
    await m.sent(first, "CONFIRMED", host.lastHash());
    const next = await m.approve(deposit(100));
    expect(host.submit(next)).toBe("TOOK_EFFECT");
    expect(host.effects).toEqual(["deposit", "deposit"]);
  });

  it("gives a new nonce once the earlier entry has expired", async () => {
    const m = await member();
    const old = await m.approve(deposit(100));
    host.ledger = nonceOf(old).signatureExpirationLedger + 1;
    const next = await m.approve(deposit(100));
    expect(nonceOf(next).nonce).not.toBe(nonceOf(old).nonce);
  });

  it("keeps different operations, vaults and members apart", async () => {
    const [m, other] = [await member(), await member()];
    const calls = [deposit(1), deposit(1, otherVault), repay(1), call(mandate, "pause"), call(vault, "request_redeem", i128(1), u64(1)), call(vault, "cancel_redeem", u64(1)), call(vault, "cancel_redeem", u64(2))];
    const signed = [];
    for (const c of calls) signed.push(await m.approve(c));
    signed.push(await other.approve(deposit(1)));
    expect(new Set(signed.map((s) => nonceOf(s).nonce)).size).toBe(signed.length);
    for (const s of signed) expect(host.submit(s)).toBe("TOOK_EFFECT");
  });
});

describe("an earlier approval that took effect after all", () => {
  /** Where a stranger can send the first entry, which is public from the moment its transaction failed. */
  const STEPS = ["after our attempt failed", "before the retry is prepared", "after the retry is prepared", "after the retry is signed", "after the retry is sent"] as const;

  it.each(FLOWS)("%s: a stranger's submission between any two steps never adds a second effect unnoticed", async (_name, first, second) => {
    for (const at of STEPS) {
      host.ledger += 2000;
      host.effects.length = 0;
      const m = await member();
      const failed = await m.prepare(first);
      const old = await m.sign(failed);
      expect(host.submit(old, "FAILS")).toBe("FAILED");
      await m.sent(failed, "FAILED");
      const stranger = (now: typeof at) => { if (now === at) host.submit(old); };
      stranger("after our attempt failed");
      stranger("before the retry is prepared");

      const early = at === "after our attempt failed" || at === "before the retry is prepared";
      let retry: Approval;
      if (early) {
        const told = await m.prepare(second).then(() => null, (e: unknown) => e);
        expect(told).toMatchObject({ code: "EARLIER_APPROVAL_APPLIED", detail: { field: expect.stringContaining(host.lastHash().slice(0, 40)) } });
        // Asking again changes nothing until the member says they have seen it.
        await expect(m.prepare(second)).rejects.toMatchObject({ code: "EARLIER_APPROVAL_APPLIED" });
        expect(host.effects).toHaveLength(1);
        await m.acknowledge(told);
        retry = await m.prepare(second);
        expect(host.submit(await m.sign(retry))).toBe("TOOK_EFFECT");
        expect(host.effects).toHaveLength(2);
        continue;
      }
      retry = await m.prepare(second);
      stranger("after the retry is prepared");
      const signed = await m.sign(retry);
      stranger("after the retry is signed");
      const ours = host.submit(signed);
      await m.sent(retry, ours === "TOOK_EFFECT" ? "CONFIRMED" : "FAILED", ours === "TOOK_EFFECT" ? host.lastHash() : null);
      stranger("after the retry is sent");
      expect(host.effects).toHaveLength(1);
      if (ours === "TOOK_EFFECT") {
        // Ours, seen to succeed: the next one is an ordinary new one.
        await expect(m.prepare(second)).resolves.toBeDefined();
      } else {
        await expect(m.prepare(second)).rejects.toMatchObject({ code: "EARLIER_APPROVAL_APPLIED" });
      }
    }
  });

  it.each(FLOWS)("%s: is found when the stranger wraps it in a fee bump or calls through another contract", async (_name, first, second) => {
    for (const wrap of ["FEE_BUMP", "VIA_CONTRACT"] as const) {
      host.ledger += 2000;
      const m = await member();
      const failed = await m.prepare(first);
      const old = await m.sign(failed);
      host.submit(old, "FAILS");
      await m.sent(failed, "FAILED");
      expect(host.submit(old, "SUCCEEDS", wrap)).toBe("TOOK_EFFECT");
      await expect(m.prepare(second)).rejects.toMatchObject({ code: "EARLIER_APPROVAL_APPLIED", detail: { field: expect.stringContaining(`.${host.lastHash().slice(0, 40)}`) } });
    }
  });

  it.each(FLOWS)("%s: the retry taking effect leaves nothing for the old one, and the other way round", async (_name, first, second) => {
    for (const oldFirst of [true, false]) {
      host.effects.length = 0;
      const m = await member();
      const old = await m.approve(first);
      const retry = await m.approve(second);
      expect((oldFirst ? [old, retry] : [retry, old]).map((s) => host.submit(s))).toEqual(["TOOK_EFFECT", "NONCE_USED"]);
    }
  });

  const failedOnce = async (c: Call = deposit(100)) => {
    const m = await member();
    const approval = await m.prepare(c);
    const old = await m.sign(approval);
    host.submit(old, "FAILS");
    await m.sent(approval, "FAILED");
    return { m, old };
  };
  const expire = (signed: string) => { host.ledger = nonceOf(signed).signatureExpirationLedger + 1; };

  it("an uncertain send that did succeed is told, with the transaction and its events recorded", async () => {
    const m = await member();
    const approval = await m.prepare(deposit(100));
    host.submit(await m.sign(approval));
    await m.sent(approval, "UNKNOWN", host.lastHash());
    await expect(m.prepare(deposit(100))).rejects.toMatchObject({ code: "EARLIER_APPROVAL_APPLIED", detail: { field: `deposit.${host.lastHash().slice(0, 40)}` } });
    expect((await db.pool.query("SELECT fn, tx_hash, events FROM landed_approvals WHERE user_id = $1", [m.userId])).rows)
      .toEqual([{ fn: "deposit", tx_hash: host.lastHash(), events: [{ contract: vault, name: "deposit" }] }]);
  });

  it("says nothing when the transaction that used it is one the redemption worker saw succeed", async () => {
    const c = call(vault, "unwind_for_exit", u64(7), address(fixtureAddress("pool")));
    const m = await member();
    host.submit(await m.approve(c));
    await db.pool.query("INSERT INTO executions (id, action_key, kind, state, tx_hash, expected) VALUES ($1, $2, 'REDEMPTION', 'CONFIRMED', $3, '{}')",
      [randomUUID(), `redeem:${randomUUID()}`, host.lastHash()]);
    await expect(m.prepare(c)).resolves.toBeDefined();
  });

  it("is told after the entry has expired too", async () => {
    const { m, old } = await failedOnce();
    host.submit(old);
    expire(old);
    await expect(m.prepare(deposit(100))).rejects.toMatchObject({ code: "EARLIER_APPROVAL_APPLIED" });
    // Long after, when the nonce itself is forgotten, the events still say so.
    const later = await failedOnce();
    host.submit(later.old);
    host.ledger += 5000;
    await expect(later.m.prepare(deposit(100))).rejects.toMatchObject({ code: "EARLIER_APPROVAL_APPLIED" });
  });

  it("does not take a lagging node's word that the nonce was never used", async () => {
    const { m, old } = await failedOnce();
    host.submit(old);
    expire(old);
    host.readLag = 100;
    await expect(m.prepare(deposit(100))).rejects.toMatchObject({ code: "EARLIER_APPROVAL_APPLIED" });
  });

  it("says nothing when the failed entry expired unused", async () => {
    for (const after of [1, 5000]) {
      const { m, old } = await failedOnce();
      host.ledger = nonceOf(old).signatureExpirationLedger + after;
      await expect(m.prepare(deposit(100))).resolves.toBeDefined();
    }
  });

  it.each(["SILENT", "DOWN"] as const)("refuses while the effect cannot be read (%s), and after expiry decides from a fresh read", async (events) => {
    const { m, old } = await failedOnce();
    host.submit(old);
    host.events = events;
    const left = nonceOf(old).signatureExpirationLedger - host.ledger;
    await expect(m.prepare(deposit(100))).rejects.toMatchObject({ code: "EARLIER_APPROVAL_UNREADABLE", detail: { field: String((left + 1) * 6) } });
    expire(old);
    if (events === "DOWN") await expect(m.prepare(deposit(100))).rejects.toMatchObject({ code: "READ_UNAVAILABLE" });
    host.events = "SILENT";
    const told = await m.prepare(deposit(100)).then(() => null, (e: unknown) => e);
    expect(told).toMatchObject({ code: "EARLIER_APPROVAL_APPLIED", detail: { field: expect.stringMatching(/^deposit\.x[0-9a-f]{40}$/) } });
    await m.acknowledge(told);
    await expect(m.prepare(deposit(100))).resolves.toBeDefined();
  });

  it.each(["request_redeem", "pause"])("does not hold %s past the expiry, whether or not events can be read", async (fn) => {
    const c = fn === "pause" ? call(mandate, "pause") : call(vault, "request_redeem", i128(10), u64(1));
    const { m, old } = await failedOnce(c);
    host.submit(old);
    host.events = "DOWN";
    expire(old);
    const told = await m.prepare(c).then(() => null, (e: unknown) => e);
    expect(told).toMatchObject({ code: "EARLIER_APPROVAL_APPLIED" });
    await m.acknowledge(told);
    await expect(m.prepare(c)).resolves.toBeDefined();
  });

  it("asks for a confirmation when the entry is too old for the RPC to say anything", async () => {
    const { m } = await failedOnce();
    host.ledger += 5000;
    host.oldestLedger = host.ledger - 10;
    await expect(m.prepare(deposit(100))).rejects.toMatchObject({ code: "EARLIER_APPROVAL_UNCHECKED", detail: { field: expect.stringContaining("deposit.x") } });
  });

  it.each(["request_redeem", "pause"])("does not say %s went through when that could not be checked, and holds it no longer", async (fn) => {
    const c = fn === "pause" ? call(mandate, "pause") : call(vault, "request_redeem", i128(10), u64(1));
    // It never took effect, but by now the nonce would be forgotten either way and the events cannot be read.
    const { m } = await failedOnce(c);
    host.ledger += 5000;
    host.events = "DOWN";
    const told = await m.prepare(c).then(() => null, (e: unknown) => e);
    expect(told).toMatchObject({ code: "EARLIER_APPROVAL_UNCHECKED", detail: { field: expect.stringMatching(new RegExp(`^${fn}\\.x[0-9a-f]{40}$`)) } });
    // The same answer when asked again, from what was kept.
    await expect(m.prepare(c)).rejects.toMatchObject({ code: "EARLIER_APPROVAL_UNCHECKED" });
    await m.acknowledge(told);
    await expect(m.prepare(c)).resolves.toBeDefined();
  });

  it("lets only the member it concerns acknowledge it, and only once", async () => {
    const [{ m, old }, other] = [await failedOnce(), await member()];
    host.submit(old);
    const told = await m.prepare(deposit(100)).then(() => null, (e: unknown) => e);
    await expect(other.acknowledge(told)).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
    await m.acknowledge(told);
    await expect(m.acknowledge(told)).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
  });
});

describe("a node that claims a ledger past the expiry before there was time for it", () => {
  it.each(["deposit", "pause"])("is not believed: the retry of %s shares the old nonce and can be signed", async (fn) => {
    const c = fn === "pause" ? call(mandate, "pause") : deposit(100);
    const m = await member();
    const old = await m.approve(c);
    host.ahead = 500;
    const retry = await m.prepare(c);
    expect(retry.signatureExpirationLedger).toBe(nonceOf(old).signatureExpirationLedger);
    expect(new Date(retry.expiresAt).getTime()).toBeGreaterThan(Date.now());
    const next = await m.sign(retry);
    expect(nonceOf(next).nonce).toBe(nonceOf(old).nonce);
    host.ahead = 0;
    expect([host.submit(old), host.submit(next)]).toEqual(["TOOK_EFFECT", "NONCE_USED"]);
  });

  it("does not make it forget an approval that is still waiting to be signed", async () => {
    const m = await member();
    const waiting = await m.prepare(deposit(100));
    host.ahead = 500;
    await m.prepare(repay(1));
    const old = await m.sign(waiting);
    host.ahead = 0;
    const retry = await m.approve(deposit(100));
    expect([host.submit(old), host.submit(retry)]).toEqual(["TOOK_EFFECT", "NONCE_USED"]);
  });

  it("is believed once enough time has passed for those ledgers", async () => {
    const m = await member();
    const old = await m.approve(deposit(100));
    // 37 ledgers at no less than 4 s each.
    host.ledger = nonceOf(old).signatureExpirationLedger + 1;
    expect(nonceOf(await m.approve(deposit(100))).nonce).not.toBe(nonceOf(old).nonce);
  });
});

describe("too little time left to sign", () => {
  const remaining = async (c: Call, left: number) => {
    const m = await member();
    const old = await m.approve(c);
    host.ledger = nonceOf(old).signatureExpirationLedger - left;
    return { m, old };
  };

  it("says how long to wait, and asks again after that", async () => {
    const { m, old } = await remaining(deposit(100), 11);
    await expect(m.prepare(deposit(100))).rejects.toMatchObject({ code: "EARLIER_APPROVAL_LIVE", detail: { field: "72" } });
    host.ledger += 12;
    const next = await m.approve(deposit(100));
    expect([host.submit(old), host.submit(next)]).toEqual(["EXPIRED", "TOOK_EFFECT"]);
  });

  it("uses the same nonce and expiry, with a shorter time to sign, while there is enough", async () => {
    const { m, old } = await remaining(deposit(100), 12);
    const retry = await m.prepare(deposit(100));
    expect(retry.signatureExpirationLedger).toBe(nonceOf(old).signatureExpirationLedger);
    expect(new Date(retry.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(60_000);
  });

  it.each(["pause", "revoke_agent"])("waits less for %s, never longer than the earlier entry lives", async (fn) => {
    const { m } = await remaining(call(mandate, fn), 6);
    await expect(m.prepare(call(mandate, fn))).resolves.toBeDefined();
    host.ledger += 1;
    await expect(m.prepare(call(mandate, fn))).rejects.toMatchObject({ code: "EARLIER_APPROVAL_LIVE", detail: { field: "36" } });
  });

  it("refuses when the used nonce cannot be read", async () => {
    const m = await member();
    await m.approve(deposit(100));
    const blind = createApprovals({
      pool: db.pool, client: { ...host.client(), rpc: async () => ({ ...await host.client().rpc(), getLedgerEntries: async () => { throw new Error("FIXTURE down"); } }) },
      ...TESTNET_SMART_ACCOUNT, relyingParty, sponsorAddress: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    });
    const credential = (await db.pool.query<{ credential_id: string; user_id: string }>("SELECT c.credential_id, c.user_id FROM credentials c JOIN users u ON u.id = c.user_id WHERE u.smart_account = $1", [m.account])).rows[0]!;
    await expect(blind.prepare({ userId: credential.user_id, credentialId: credential.credential_id, contract: vault, fn: "deposit", args: [address(m.account), i128(1)] }, origin))
      .rejects.toMatchObject({ code: "READ_UNAVAILABLE" });
  });
});

describe("what is kept", () => {
  it("is hashes, numbers and execution names; a row nothing can come of is pruned", async () => {
    await db.pool.query("DELETE FROM approval_nonces");
    const m = await member();
    await m.prepare(deposit(100));
    const done = await m.prepare(deposit(100, otherVault));
    host.submit(await m.sign(done));
    await m.sent(done, "CONFIRMED", host.lastHash());
    await m.approve(call(mandate, "pause"));
    const columns = await db.pool.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_name = 'approval_nonces' ORDER BY ordinal_position");
    expect(columns.rows.map((r) => r.column_name)).toEqual(["network", "slot", "nonce", "first_ledger", "expires_ledger", "signed", "action_keys", "issued_at"]);
    host.ledger += 1000;
    await m.approve(repay(1));
    // The unsigned and the confirmed are gone. The one signed and never heard of again is still to be found out about.
    expect((await db.pool.query("SELECT signed FROM approval_nonces WHERE expires_ledger < $1", [host.ledger])).rows).toEqual([{ signed: true }]);
    host.ledger += 130_000;
    await m.approve(repay(2));
    expect((await db.pool.query("SELECT 1 FROM approval_nonces WHERE expires_ledger < $1", [host.ledger])).rowCount).toBe(0);
  });
});
