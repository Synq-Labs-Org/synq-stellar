/** LOCAL_UNIT: how long an earlier try holds back a new one, against the real tables and the database's clock. */
import { randomBytes, randomUUID } from "node:crypto";
import { Account, Address, Keypair, Networks, SorobanDataBuilder, StrKey, XdrLargeInt, xdr } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { createWake } from "../src/wake/index.ts";

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
beforeAll(async () => { db = await temporaryDatabase(); }, 120_000);
afterAll(async () => { await db?.drop(); });

const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: Address.fromString(StrKey.encodeContract(Buffer.alloc(32, 9))).toScAddress(), key: xdr.ScVal.scvU32(1), durability: xdr.ContractDataDurability.persistent }));
const payer = Keypair.random().publicKey();
const hash = () => randomBytes(32).toString("hex");

/** A node whose entry is asleep and which has not answered for any transaction, unless `found` says so. */
const chain = (found: string, xlm = 0n) => ({
  network: { passphrase: Networks.TESTNET },
  rpc: async () => ({
    getAccount: async (id: string) => new Account(id, "1"),
    getLedgerEntries: async () => ({ latestLedger: 100, entries: [{ key, liveUntilLedgerSeq: 0, val: {} }] }),
    simulateTransaction: async () => ({ _parsed: true, id: "F", latestLedger: 100, events: [], minResourceFee: "500000", transactionData: new SorobanDataBuilder(),
      result: { auth: [], retval: new XdrLargeInt("i128", xlm).toScVal() } }),
    getTransaction: async () => ({ status: found }),
  }),
});

/** An operation's id is the challenge it was prepared under. */
async function operationOf(user: string, kind: string): Promise<string> {
  const id = randomUUID();
  await db.pool.query("INSERT INTO challenges (id, challenge, purpose, user_id, origin, rp_id, expires_at) VALUES ($1, $2, 'APPROVE', $3, 'http://localhost', 'localhost', now())",
    [id, randomBytes(32), user]);
  await db.pool.query("INSERT INTO operations (id, user_id, kind, approval) VALUES ($1, $2, $3, '{}')", [id, user, kind]);
  return id;
}

/** A member with a step of their own that was refused because an entry is archived. */
async function member() {
  const user = randomUUID();
  await db.pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, 'waking', $2)", [user, "00".repeat(32)]);
  const operation = await operationOf(user, "EXIT");
  await db.pool.query(`INSERT INTO executions (id, action_key, kind, state, expected, effect, denial_code) VALUES ($1, $2, 'SPONSORED', 'REJECTED', '{}', $3, 'RESTORE_NEEDED')`,
    [randomUUID(), `sponsor:${user}:${operation}`, JSON.stringify({ keys: [key.toXdr("base64")] })]);
  return { user, operation };
}

async function pending(user: string, operation: string, found = "NOT_FOUND"): Promise<boolean> {
  const wake = createWake({ pool: db.pool, client: chain(found) as never, origin: "http://localhost", approvals: {} as never, sponsorFor: (() => ({})) as never,
    anyAccount: payer, recipient: payer, usdc: {} as never });
  return (await wake.quote(user, operation)).pending !== null;
}

describe("an earlier try", () => {
  it.each([[-60, true], [10, true], [45, false]])("a wallet's restore whose time ended %s s ago holds back a new one: %s", async (ago, held) => {
    const { user, operation } = await member();
    await db.pool.query("INSERT INTO wake_sends (tx_hash, user_id, until) VALUES ($1, $2, now() - make_interval(secs => $3))", [hash(), user, ago]);
    expect(await pending(user, operation)).toBe(held);
  });

  it("no longer holds anything back once the ledger has answered for it", async () => {
    const { user, operation } = await member();
    await db.pool.query("INSERT INTO wake_sends (tx_hash, user_id, until) VALUES ($1, $2, now() + interval '1 minute')", [hash(), user]);
    expect(await pending(user, operation, "FAILED")).toBe(false);
  });

  it.each([[10, "UNKNOWN", true], [45, "UNKNOWN", false], [-60, "CONFIRMED", false]] as const)("a payment whose time ended %s s ago, %s, holds back a new one: %s", async (ago, state, held) => {
    const { user, operation } = await member();
    const paid = await operationOf(user, "WAKE_PAYMENT");
    await db.pool.query(`INSERT INTO executions (id, action_key, kind, state, tx_hash, valid_until, expected) VALUES ($1, $2, 'SPONSORED', $3, $4, now() - make_interval(secs => $5), '{}')`,
      [randomUUID(), `sponsor:${user}:${paid}`, state, hash(), ago]);
    expect(await pending(user, operation)).toBe(held);
  });
});

describe("a send from the member's own account", () => {
  it("can be woken for like any other step, and its payment is filed under no group", async () => {
    const user = randomUUID();
    const account = StrKey.encodeContract(randomBytes(32));
    await db.pool.query("INSERT INTO users (id, display_name, network_id, smart_account) VALUES ($1, 'euros', $2, $3)", [user, "00".repeat(32), account]);
    const send = randomUUID();
    await db.pool.query(`INSERT INTO account_sends (id, user_id, network_id, idempotency_key, request_hash, effect_hash, source, destination, asset, atoms, approval, expires_at)
      VALUES ($1, $2, $3, 'wake-euro-send-1', $3, $3, $4, $5, 'EURC', 1, '{}', now())`, [send, user, "00".repeat(32), account, payer]);
    await db.pool.query(`INSERT INTO executions (id, action_key, kind, state, expected, effect, denial_code) VALUES ($1, $2, 'SPONSORED', 'REJECTED', '{}', $3, 'RESTORE_NEEDED')`,
      [randomUUID(), `sponsor:${user}:${send}`, JSON.stringify({ keys: [key.toXdr("base64")] })]);

    const entry = new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({ subInvocations: [], function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: Address.fromString(account).toScAddress(), functionName: "transfer", args: [] })) }) });
    const approvals = {
      choose: async () => ({ credentialId: "cred" }),
      prepare: async () => {
        const challengeId = randomUUID();
        await db.pool.query("INSERT INTO challenges (id, challenge, purpose, user_id, origin, rp_id, expires_at) VALUES ($1, $2, 'APPROVE', $3, 'http://localhost', 'localhost', now())",
          [challengeId, randomBytes(32), user]);
        return { challengeId, authDigest: "ab".repeat(32), unsignedEntry: entry.toXdr("base64"), publicKey: { rpId: "localhost", allowCredentials: [] },
          networkPassphrase: Networks.TESTNET, contextRuleId: 0, expiresAt: new Date().toISOString() };
      },
    };
    const wake = createWake({ pool: db.pool, client: chain("NOT_FOUND", 100_000_000n) as never, origin: "http://localhost", approvals: approvals as never,
      sponsorFor: (() => ({})) as never, anyAccount: payer, recipient: payer, usdc: {} as never });
    expect(await wake.quote(user, send)).toMatchObject({ needed: true });
    const made = await wake.pay(user, send);
    const { rows } = await db.pool.query("SELECT kind, group_id FROM operations WHERE id = $1 AND user_id = $2", [made.operationId, user]);
    expect(rows).toEqual([{ kind: "WAKE_PAYMENT", group_id: null }]);
  });
});

describe("a step towards another chain", () => {
  it("is woken for by what was sent for it, and only by the member who sent it", async () => {
    const { user } = await member(), other = (await member()).user;
    const step = randomUUID();
    await db.pool.query(`INSERT INTO executions (id, action_key, kind, state, expected, effect, denial_code) VALUES ($1, $2, 'SPONSORED', 'REJECTED', '{}', $3, 'RESTORE_NEEDED')`,
      [randomUUID(), `sponsor:${user}:${step}`, JSON.stringify({ keys: [key.toXdr("base64")] })]);
    const wake = createWake({ pool: db.pool, client: chain("NOT_FOUND") as never, origin: "http://localhost", approvals: {} as never, sponsorFor: (() => ({})) as never,
      anyAccount: payer, recipient: payer, usdc: {} as never });
    expect(await wake.quote(user, step)).toMatchObject({ needed: true });
    await expect(wake.quote(other, step)).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
  });
});
