/** Outside-wallet sign-in, linking and step-up against real Postgres and real Stellar keypairs. */
import { createHash, randomUUID } from "node:crypto";
import { Account, Keypair, Networks, Operation, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChainClient, type RpcPort } from "../../chain-stellar/src/index.ts";
import { STELLAR_TESTNET_EPOCH, TESTNET_PASSPHRASE } from "../../domain/src/index.ts";
import { withTransaction, type Pool } from "../../ledger/src/index.ts";
import { temporaryDatabase } from "../../ledger/test/db.ts";
import {
  assertSoleControl, createWalletLinks, createWalletLogin, emailKeys, parseEmail,
  recordStepUp, sep53Hash, signInWith, stepTarget, walletLookup,
} from "../src/index.ts";

const ORIGIN = "http://localhost:5173";
const OTHER_ORIGIN = "https://other.example";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const KEYS = emailKeys({
  EMAIL_LOOKUP_KEY: Buffer.alloc(32, 1).toString("base64"),
  EMAIL_KEYS: `k1:${Buffer.alloc(32, 2).toString("base64")}`,
})!;

/** Master weight, low, medium, high per account address; absent means unfunded. */
const thresholds = new Map<string, [number, number, number, number]>();
let chainDown = false;
let badEntry = false;
let ledgerReads = 0;
let sentCount = 0;

const rpc = {
  getNetwork: async () => ({ passphrase: TESTNET_PASSPHRASE }),
  async getLedgerEntries(key: xdr.LedgerKey) {
    ledgerReads += 1;
    if (chainDown) throw new Error("rpc unavailable");
    if (badEntry) return { latestLedger: 50, entries: [{ val: { type: "contractData" } }] };
    for (const [address, t] of thresholds) {
      const own = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrPublicKey() }));
      if (own.toXdr("base64") === key.toXdr("base64")) {
        return { latestLedger: 50, entries: [{ val: { type: "account", account: { thresholds: { toXdr: () => Buffer.from(t) } } } }] };
      }
    }
    return { latestLedger: 50, entries: [] };
  },
  sendTransaction: async () => { sentCount += 1; throw new Error("never submit"); },
} as unknown as RpcPort;
const client = createChainClient({ rpcUrl: "https://rpc.invalid", server: rpc });

const signMsg = (kp: Keypair, payload: string) => Buffer.from(kp.sign(sep53Hash(payload))).toString("base64");
const signTx = (kp: Keypair, payload: string, passphrase = TESTNET_PASSPHRASE) => {
  const tx = TransactionBuilder.fromXDR(payload, passphrase);
  tx.sign(kp);
  return tx.toXDR();
};

const browser = (flow = sha(randomUUID()), ip = "127.0.0.1", origin = ORIGIN, platform: string | null = "macOS") =>
  ({ flow, ip, origin, platform });

describe("wallet login service", () => {
  let db: Awaited<ReturnType<typeof temporaryDatabase>>;
  let pool: Pool;
  let service: ReturnType<typeof createWalletLogin>;
  let fundingLinks: ReturnType<typeof createWalletLinks>;

  beforeAll(async () => {
    db = await temporaryDatabase();
    pool = db.pool;
    service = createWalletLogin({ pool, client, origins: [ORIGIN, OTHER_ORIGIN], keys: KEYS, registrationsPerIpPerDay: 50 });
    fundingLinks = createWalletLinks({ pool, client, origins: [ORIGIN] });
  });
  afterAll(() => db.drop());

  const makeEmailUser = async () => {
    const addr = parseEmail(`user-${randomUUID()}@example.com`);
    const lookup = KEYS.lookup(addr);
    const sealed = KEYS.seal(addr.deliver, "address");
    const { userId } = await withTransaction(pool, (c) => signInWith(c, { kind: "EMAIL", lookup, sealed }, client.network.networkId, async () => {}));
    const sessionHash = sha(randomUUID());
    await pool.query("INSERT INTO sessions (token_hash, user_id, expires_at, method) VALUES ($1,$2,now()+interval '1 hour','EMAIL')", [sessionHash, userId]);
    return { userId, holder: { userId, hash: sessionHash }, lookup, sealed };
  };

  it("signs in by SEP-53 and SEP-10 with distinct non-financial payloads and sends nothing to chain", async () => {
    const kp = Keypair.random();
    const b = browser();
    const ch = await service.challenge(b, null, { purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    expect(ch.payload).toContain("sign in to Sync");
    expect(ch.payload).toContain("moves no money");
    expect(ch.payload).toContain(ORIGIN);
    expect(ch.payload).toContain(TESTNET_PASSPHRASE);
    expect(ch.payload).toContain(kp.publicKey());
    expect(ch.payload).toContain(ch.challengeId);
    expect(ch.payload).toContain(ch.expiresAt.toISOString());
    expect(ch.payload).toContain("SIGN_IN_TO_SYNC");

    const beforeReads = ledgerReads;
    const outcome = await service.verify(b, null, { challengeId: ch.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp, ch.payload) });
    expect(outcome.result).toBe("SIGNED_IN");
    expect(ledgerReads).toBeGreaterThan(beforeReads);
    if (outcome.result !== "SIGNED_IN") throw new Error("expected signed in");
    const userId = outcome.session.user.id;
    expect((await pool.query("SELECT method, platform FROM sessions WHERE token_hash = $1", [sha(outcome.session.token)])).rows[0])
      .toEqual({ method: "WALLET", platform: "macOS" });
    expect((await pool.query("SELECT smart_account, username FROM users WHERE id = $1", [userId])).rows[0])
      .toEqual({ smart_account: null, username: null });

    // Same wallet via SEP-10 on another browser returns the same user.
    const b2 = browser();
    const ch2 = await service.challenge(b2, null, { purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP10_TRANSACTION", networkPassphrase: TESTNET_PASSPHRASE });
    const tx = TransactionBuilder.fromXDR(ch2.payload, TESTNET_PASSPHRASE);
    if (!("source" in tx)) throw new Error("fee bump");
    expect(tx.sequence).toBe("0");
    expect(tx.source).toBe("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF");
    expect(tx.signatures).toHaveLength(0);
    const ops = tx.operations.map((o) => o.type === "manageData" ? [o.name, o.value ? Buffer.from(o.value).toString("utf8") : undefined] : []);
    expect(ops).toContainEqual(["sync purpose", "SIGN_IN_TO_SYNC"]);
    expect(ops).toContainEqual(["sync moves money", "no"]);
    expect(ops).toContainEqual(["sync origin", ORIGIN]);
    expect(ops).toContainEqual(["sync challenge", ch2.challengeId]);
    expect(ops).toContainEqual(["sync address", kp.publicKey()]);

    const outcome2 = await service.verify(b2, null, { challengeId: ch2.challengeId, networkPassphrase: TESTNET_PASSPHRASE, transaction: signTx(kp, ch2.payload) });
    expect(outcome2.result).toBe("SIGNED_IN");
    if (outcome2.result === "SIGNED_IN") expect(outcome2.session.user.id).toBe(userId);
    expect(sentCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM executions")).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM activation_grants")).rowCount).toBe(0);
  });

  it("refuses cross-purpose proofs between funding wallet, SIGN_IN, LINK and STEP_UP", async () => {
    const { userId, holder } = await makeEmailUser();
    const kp = Keypair.random();
    const b = browser();

    // Funding wallet challenge signature cannot verify wallet login.
    const fundCh = await fundingLinks.challenge(userId, holder.hash, ORIGIN, { address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    const fundSig = signMsg(kp, fundCh.payload);
    await expect(service.verify(b, null, { challengeId: fundCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: fundSig }))
      .rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "UNKNOWN" } });

    const signInCh = await service.challenge(b, null, { purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    await expect(service.verify(b, null, { challengeId: signInCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: fundSig }))
      .rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "SIGNATURE" } });

    // Login challenge cannot verify funding link.
    const signInCh2 = await service.challenge(b, null, { purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    const signInSig = signMsg(kp, signInCh2.payload);
    await expect(fundingLinks.verify(userId, holder.hash, ORIGIN, { challengeId: signInCh2.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signInSig }))
      .rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "UNKNOWN" } });

    // SIGN_IN signature cannot satisfy LINK challenge.
    const linkCh = await service.challenge(b, holder, { purpose: "LINK", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    expect(linkCh.payload).toContain("LINK_LOGIN_WALLET");
    await expect(service.verify(b, holder, { challengeId: linkCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signInSig }))
      .rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "SIGNATURE" } });

    // LINK signature cannot satisfy STEP_UP challenge.
    const linkCh2 = await service.challenge(b, holder, { purpose: "LINK", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    const linkSig = signMsg(kp, linkCh2.payload);
    const stepCh = await service.challenge(b, holder, {
      purpose: "STEP_UP", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE,
      step: { action: "FIRST_PASSKEY", target: "" },
    });
    expect(stepCh.payload).toContain("STEP_UP_LOGIN");
    expect(stepCh.payload).toContain("FIRST_PASSKEY");
    await expect(service.verify(b, holder, { challengeId: stepCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: linkSig }))
      .rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "SIGNATURE" } });
  });

  it("enforces auth, flow/session binding, expiry, replay, origin, network, epoch and C-address refusal", async () => {
    const { userId, holder } = await makeEmailUser();
    const kp = Keypair.random();
    const other = Keypair.random();
    const b = browser();

    // Unauthenticated LINK and STEP_UP refused.
    await expect(service.challenge(b, null, { purpose: "LINK", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE }))
      .rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    await expect(service.challenge(b, null, {
      purpose: "STEP_UP", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE,
      step: { action: "FIRST_PASSKEY", target: "" },
    })).rejects.toMatchObject({ code: "UNAUTHENTICATED" });

    // C-address and all-zero account refused.
    await expect(service.challenge(b, null, { purpose: "SIGN_IN", address: "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F", method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE }))
      .rejects.toMatchObject({ code: "REQUEST_INVALID", detail: { field: "address" } });
    await expect(service.challenge(b, null, { purpose: "SIGN_IN", address: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE }))
      .rejects.toMatchObject({ code: "REQUEST_INVALID", detail: { field: "address" } });

    // Wrong origin on challenge & verify.
    await expect(service.challenge(browser(sha(randomUUID()), "127.0.0.1", "https://evil.example"), null, {
      purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE,
    })).rejects.toMatchObject({ code: "ORIGIN_REFUSED" });
    const originCh = await service.challenge(b, null, { purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    await expect(service.verify(browser(b.flow, "127.0.0.1", OTHER_ORIGIN), null, {
      challengeId: originCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp, originCh.payload),
    })).rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "ORIGIN" } });

    // Wrong flow cannot consume owner's SIGN_IN challenge.
    const flowCh = await service.challenge(b, null, { purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    await expect(service.verify(browser(), null, {
      challengeId: flowCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp, flowCh.payload),
    })).rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "SESSION" } });
    // Legitimate flow still succeeds, then replay fails.
    expect((await service.verify(b, null, {
      challengeId: flowCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp, flowCh.payload),
    })).result).toBe("SIGNED_IN");
    await expect(service.verify(b, null, {
      challengeId: flowCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp, flowCh.payload),
    })).rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "UNKNOWN" } });

    // Corrupt signature burns challenge; wrong signer burns challenge.
    const badSigCh = await service.challenge(b, null, { purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    await expect(service.verify(b, null, { challengeId: badSigCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: "not-valid-sig" }))
      .rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "SIGNATURE" } });
    await expect(service.verify(b, null, { challengeId: badSigCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp, badSigCh.payload) }))
      .rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "UNKNOWN" } });

    const wrongSignerCh = await service.challenge(b, null, { purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    await expect(service.verify(b, null, { challengeId: wrongSignerCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(other, wrongSignerCh.payload) }))
      .rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "SIGNATURE" } });

    // Expired challenge refused.
    const expCh = await service.challenge(b, null, { purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    await pool.query("UPDATE wallet_login_challenges SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1", [expCh.challengeId]);
    await expect(service.verify(b, null, { challengeId: expCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp, expCh.payload) }))
      .rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "EXPIRED" } });

    // Wrong network passphrase, epoch, and SEP-10 wrong network / fee bump / tampered tx.
    await expect(service.challenge(b, null, { purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: Networks.PUBLIC }))
      .rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "NETWORK" } });
    const netCh = await service.challenge(b, null, { purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP10_TRANSACTION", networkPassphrase: TESTNET_PASSPHRASE });
    await expect(service.verify(b, null, { challengeId: netCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, transaction: signTx(kp, netCh.payload, Networks.PUBLIC) }))
      .rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "SIGNATURE" } });

    const epochCh = await service.challenge(b, null, { purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    await pool.query("UPDATE wallet_login_challenges SET epoch = $2 WHERE id = $1", [epochCh.challengeId, `${STELLAR_TESTNET_EPOCH}-old`]);
    await expect(service.verify(b, null, { challengeId: epochCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp, epochCh.payload) }))
      .rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "NETWORK" } });

    const txCh = await service.challenge(b, null, { purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP10_TRANSACTION", networkPassphrase: TESTNET_PASSPHRASE });
    const tampered = new TransactionBuilder(new Account(kp.publicKey(), "1"), { fee: "100", networkPassphrase: TESTNET_PASSPHRASE })
      .addOperation(Operation.manageData({ name: "x", value: "y" }))
      .setTimeout(300).build();
    tampered.sign(kp);
    await expect(service.verify(b, null, { challengeId: txCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, transaction: tampered.toXDR() }))
      .rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "PAYLOAD" } });

    // Fee bump wrapping the exact challenge tx is refused.
    const fbCh = await service.challenge(b, null, { purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP10_TRANSACTION", networkPassphrase: TESTNET_PASSPHRASE });
    const inner = TransactionBuilder.fromXDR(fbCh.payload, TESTNET_PASSPHRASE);
    inner.sign(kp);
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(kp, "200", inner as never, TESTNET_PASSPHRASE);
    feeBump.sign(kp);
    await expect(service.verify(b, null, { challengeId: fbCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, transaction: feeBump.toXDR() }))
      .rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "PAYLOAD" } });

    // Foreign member cannot consume or read LINK challenge.
    const otherUser = await makeEmailUser();
    const linkCh = await service.challenge(b, holder, { purpose: "LINK", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    await expect(service.verify(b, otherUser.holder, { challengeId: linkCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp, linkCh.payload) }))
      .rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "UNKNOWN" } });
    // Unauthenticated verify on LINK challenge refuses without consuming.
    await expect(service.verify(b, null, { challengeId: linkCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp, linkCh.payload) }))
      .rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    // Foreign session of same user refuses without consuming.
    const otherSession = sha(randomUUID());
    await pool.query("INSERT INTO sessions (token_hash, user_id, expires_at, method) VALUES ($1,$2,now()+interval '1 hour','EMAIL')", [otherSession, userId]);
    await expect(service.verify(b, { userId, hash: otherSession }, { challengeId: linkCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp, linkCh.payload) }))
      .rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "SESSION" } });
    // Challenge row is still unconsumed.
    expect((await pool.query("SELECT consumed_at FROM wallet_login_challenges WHERE id = $1", [linkCh.challengeId])).rows[0].consumed_at).toBeNull();
  });

  it("checks master weight >= HIGH (leaving medium check intact) and refuses when network cannot be read", async () => {
    const kp = Keypair.random();
    const addr = kp.publicKey();
    const b = browser();

    const trySignIn = async () => {
      const ch = await service.challenge(b, null, { purpose: "SIGN_IN", address: addr, method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
      return service.verify(b, null, { challengeId: ch.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp, ch.payload) });
    };

    // Weight 0 (even if high threshold is 0) -> KEY_DISABLED.
    thresholds.set(addr, [0, 0, 0, 0]);
    await expect(trySignIn()).rejects.toMatchObject({ code: "WALLET_UNSUPPORTED", detail: { field: "KEY_DISABLED" } });

    // Weight 2, medium 2, high 3 -> funding (assertSoleControl) accepts, login refuses MORE_SIGNERS_NEEDED.
    thresholds.set(addr, [2, 1, 2, 3]);
    expect((await assertSoleControl(client, addr)).funded).toBe(true);
    await expect(trySignIn()).rejects.toMatchObject({ code: "WALLET_UNSUPPORTED", detail: { field: "MORE_SIGNERS_NEEDED" } });

    // Network down -> READ_UNAVAILABLE (never assumes).
    chainDown = true;
    await expect(trySignIn()).rejects.toMatchObject({ code: "READ_UNAVAILABLE" });
    chainDown = false;

    // Non-account ledger entry -> READ_UNAVAILABLE.
    badEntry = true;
    await expect(trySignIn()).rejects.toMatchObject({ code: "READ_UNAVAILABLE" });
    badEntry = false;

    // Weight exactly equal to high threshold -> accepted.
    thresholds.set(addr, [3, 1, 2, 3]);
    const signedIn = await trySignIn();
    expect(signedIn.result).toBe("SIGNED_IN");
    if (signedIn.result !== "SIGNED_IN") throw new Error("expected signed in");

    // Re-checked on STEP_UP: dropping weight below high refuses STEP_UP.
    const holder = { userId: signedIn.session.user.id, hash: sha(signedIn.session.token) };
    thresholds.set(addr, [2, 1, 2, 3]);
    const stepCh = await service.challenge(b, holder, {
      purpose: "STEP_UP", address: addr, method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE,
      step: { action: "FIRST_PASSKEY", target: "" },
    });
    await expect(service.verify(b, holder, { challengeId: stepCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp, stepCh.payload) }))
      .rejects.toMatchObject({ code: "WALLET_UNSUPPORTED", detail: { field: "MORE_SIGNERS_NEEDED" } });
    // Raising back to high succeeds.
    thresholds.set(addr, [3, 1, 2, 3]);
    const stepCh2 = await service.challenge(b, holder, {
      purpose: "STEP_UP", address: addr, method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE,
      step: { action: "FIRST_PASSKEY", target: "" },
    });
    expect((await service.verify(b, holder, { challengeId: stepCh2.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp, stepCh2.payload) })).result).toBe("CONFIRMED");
    thresholds.delete(addr);
  });

  it("allows only one of 20 concurrent uses of one proof for SIGN_IN, LINK and STEP_UP", async () => {
    const kp = Keypair.random();
    const b = browser();
    const ch = await service.challenge(b, null, { purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    const sig = signMsg(kp, ch.payload);
    const results = await Promise.allSettled(Array.from({ length: 20 }, () =>
      service.verify(b, null, { challengeId: ch.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: sig })));
    const ok = results.filter((r) => r.status === "fulfilled");
    expect(ok).toHaveLength(1);
    const first = (ok[0] as PromiseFulfilledResult<{ result: "SIGNED_IN"; session: { user: { id: string }; token: string } }>).value;
    expect((await pool.query("SELECT count(*)::int n FROM sessions WHERE user_id = $1", [first.session.user.id])).rows[0].n).toBe(1);

    // 20 concurrent LINK uses.
    const { userId, holder } = await makeEmailUser();
    const kp2 = Keypair.random();
    await withTransaction(pool, (c) => recordStepUp(c, userId, holder.hash, { action: "LINK_WALLET", target: stepTarget("LINK_WALLET", kp2.publicKey()) }, "EMAIL"));
    const linkCh = await service.challenge(b, holder, { purpose: "LINK", address: kp2.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    const linkSig = signMsg(kp2, linkCh.payload);
    const linkResults = await Promise.allSettled(Array.from({ length: 20 }, () =>
      service.verify(b, holder, { challengeId: linkCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: linkSig })));
    expect(linkResults.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await pool.query("SELECT count(*)::int n FROM login_methods WHERE user_id = $1 AND kind = 'WALLET' AND removed_at IS NULL", [userId])).rows[0].n).toBe(1);
    expect((await pool.query("SELECT count(*)::int n FROM email_outbox WHERE template = 'METHOD_ADDED'")).rows[0].n).toBeGreaterThanOrEqual(1);

    // 20 concurrent STEP_UP uses.
    const stepCh = await service.challenge(b, holder, {
      purpose: "STEP_UP", address: kp2.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE,
      step: { action: "FIRST_PASSKEY", target: "" },
    });
    const stepSig = signMsg(kp2, stepCh.payload);
    const stepResults = await Promise.allSettled(Array.from({ length: 20 }, () =>
      service.verify(b, holder, { challengeId: stepCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: stepSig })));
    expect(stepResults.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await pool.query("SELECT count(*)::int n FROM step_ups WHERE user_id = $1 AND session_hash = $2 AND action = 'FIRST_PASSKEY'", [userId, holder.hash])).rows[0].n).toBe(1);
  });

  it("never lets a funding-only wallet sign in as, change, or step up for the member who linked it", async () => {
    const alice = await makeEmailUser();
    const bob = await makeEmailUser();
    const sharedWallet = Keypair.random();

    // Alice links sharedWallet ONLY as a funding source (wallet_bindings), NOT in login_methods.
    const fCh = await fundingLinks.challenge(alice.userId, alice.holder.hash, ORIGIN, { address: sharedWallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    await fundingLinks.verify(alice.userId, alice.holder.hash, ORIGIN, { challengeId: fCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(sharedWallet, fCh.payload) });

    // SIGN_IN with sharedWallet creates a separate member, never Alice.
    const b = browser();
    const sCh = await service.challenge(b, null, { purpose: "SIGN_IN", address: sharedWallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    const signed = await service.verify(b, null, { challengeId: sCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(sharedWallet, sCh.payload) });
    expect(signed.result).toBe("SIGNED_IN");
    if (signed.result !== "SIGNED_IN") throw new Error("expected signed in");
    expect(signed.session.user.id).not.toBe(alice.userId);
    expect((await pool.query("SELECT 1 FROM login_methods WHERE user_id = $1 AND kind = 'WALLET'", [alice.userId])).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM wallet_bindings WHERE user_id = $1 AND address = $2 AND status = 'VERIFIED'", [alice.userId, sharedWallet.publicKey()])).rowCount).toBe(1);

    // Alice cannot STEP_UP with her funding-only wallet.
    const stCh = await service.challenge(b, alice.holder, {
      purpose: "STEP_UP", address: sharedWallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE,
      step: { action: "FIRST_PASSKEY", target: "" },
    });
    await expect(service.verify(b, alice.holder, { challengeId: stCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(sharedWallet, stCh.payload) }))
      .rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });

    // Bob can LINK another funding wallet of Alice's without touching Alice's wallet_bindings.
    const bobWallet = Keypair.random();
    const afCh = await fundingLinks.challenge(alice.userId, alice.holder.hash, ORIGIN, { address: bobWallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    await fundingLinks.verify(alice.userId, alice.holder.hash, ORIGIN, { challengeId: afCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(bobWallet, afCh.payload) });
    await withTransaction(pool, (c) => recordStepUp(c, bob.userId, bob.holder.hash, { action: "LINK_WALLET", target: stepTarget("LINK_WALLET", bobWallet.publicKey()) }, "EMAIL"));
    const blCh = await service.challenge(b, bob.holder, { purpose: "LINK", address: bobWallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    expect((await service.verify(b, bob.holder, { challengeId: blCh.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(bobWallet, blCh.payload) })).result).toBe("LINKED");
    expect((await pool.query("SELECT status FROM wallet_bindings WHERE user_id = $1 AND address = $2", [alice.userId, bobWallet.publicKey()])).rows[0].status).toBe("VERIFIED");
    expect((await pool.query("SELECT 1 FROM login_methods WHERE user_id = $1 AND lookup = $2", [alice.userId, walletLookup(client.network.networkId, STELLAR_TESTNET_EPOCH, bobWallet.publicKey())])).rowCount).toBe(0);
  });

  it("enforces admitFrom IP registration cap without affecting existing members", async () => {
    const capped = createWalletLogin({ pool, client, origins: [ORIGIN], registrationsPerIpPerDay: 1 });
    const ip = "203.0.113.7";
    const kp1 = Keypair.random();
    const kp2 = Keypair.random();
    const b1 = browser(sha(randomUUID()), ip);
    const c1 = await capped.challenge(b1, null, { purpose: "SIGN_IN", address: kp1.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    expect((await capped.verify(b1, null, { challengeId: c1.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp1, c1.payload) })).result).toBe("SIGNED_IN");

    const b2 = browser(sha(randomUUID()), ip);
    const c2 = await capped.challenge(b2, null, { purpose: "SIGN_IN", address: kp2.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    await expect(capped.verify(b2, null, { challengeId: c2.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp2, c2.payload) }))
      .rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect((await pool.query("SELECT 1 FROM login_methods WHERE address = $1", [kp2.publicKey()])).rowCount).toBe(0);

    // Existing member still signs in from the capped IP.
    const c3 = await capped.challenge(b1, null, { purpose: "SIGN_IN", address: kp1.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    expect((await capped.verify(b1, null, { challengeId: c3.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp1, c3.payload) })).result).toBe("SIGNED_IN");
  });
});
