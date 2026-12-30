/**
 * The email about a passkey: when the first one is stored, and when the ledger is seen to hold one more or one fewer.
 * The real server and outbox worker on a temporary database. LOCAL_UNIT chain fixture, EMULATOR passkeys, and no email
 * leaves: the sender is a function in this file.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmailOutboxWorker } from "../../../apps/api/src/sign-in/email/outbox.ts";
import type { EmailSendInput, EmailSendResult } from "../../../apps/api/src/sign-in/email/provider.ts";
import {
  ADDRESS_USE, createAccountFollower, createSessions, emailKeys, hashToken, outboxUse, parseEmail, PASSKEY_NOTICES_PER_DAY, queuePasskeyNotice, recordFirstPasskeyProof,
  signInWith, syncAccount, TESTNET_SMART_ACCOUNT, type ProvenMethod,
} from "../../../packages/identity/src/index.ts";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { withTransaction } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import type { AccountOperation } from "../../../packages/schemas/src/index.ts";
import { LocalChain } from "./local-chain.ts";
import { addPasskey, ORIGIN, signUp, startServer, type Member } from "./support.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** An address belongs to one member, so each test takes its own. */
let made = 0;
const address = () => `mei${++made}@example.com`;
const KEYS = emailKeys({ EMAIL_LOOKUP_KEY: randomBytes(32).toString("base64"), EMAIL_KEYS: `k1:${randomBytes(32).toString("base64")}` })!;
const WEBAUTHN = TESTNET_SMART_ACCOUNT.webauthnVerifier;

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let chain: LocalChain;
let server: Awaited<ReturnType<typeof startServer>>;

beforeAll(async () => {
  db = await temporaryDatabase();
  chain = new LocalChain();
  server = await startServer(db.pool, chain);
});
afterAll(async () => {
  await server.app.close();
  await db.drop();
});
beforeEach(async () => {
  await db.pool.query("UPDATE sessions SET revoked_at = now() WHERE revoked_at IS NULL");
  await db.pool.query("UPDATE operations SET synced_at = now() WHERE synced_at IS NULL");
  await db.pool.query("DELETE FROM registration_usage");
  await db.pool.query("DELETE FROM email_outbox");
});
afterEach(() => { chain.send = "ACCEPT"; });

const http = (...args: Parameters<typeof server.http>) => server.http(...args);
const client = () => chain.client();
const follow = () => createAccountFollower({ pool: db.pool, client: client(), webauthnVerifier: WEBAUTHN })();

const giveEmail = async (userId: string, address: string) => {
  await db.pool.query("INSERT INTO login_methods (id, user_id, kind, lookup, sealed_email) VALUES (gen_random_uuid(), $1, 'EMAIL', $2, $3)",
    [userId, KEYS.lookup(parseEmail(address)), KEYS.seal(address, ADDRESS_USE)]);
};
const takeEmail = (userId: string) => db.pool.query("UPDATE login_methods SET removed_at = now(), sealed_email = NULL WHERE user_id = $1", [userId]);

/** What waits to be sent, in the order written, with the address it would go to. */
const queued = async () => (await db.pool.query<{ template: string; sealed: string }>(
  "SELECT template, sealed FROM email_outbox WHERE template LIKE 'PASSKEY_%' ORDER BY created_at")).rows.map((r) => `${r.template} ${KEYS.open(r.sealed, ADDRESS_USE)}`);

/** A member who just signed in and has no passkey yet, as the sign-in routes leave them. */
async function signedIn(method: ProvenMethod) {
  const token = await withTransaction(db.pool, async (tx) => {
    const { userId } = await signInWith(tx, method, client().network.networkId, async () => {});
    const issued = await createSessions(db.pool, { ttlSeconds: 3600, now: Date.now }).issue(userId, { method: method.kind }, tx);
    await recordFirstPasskeyProof(tx, userId, hashToken(issued.token), method.kind);
    return issued;
  });
  return { userId: token.user.id, cookie: `sync_session=${token.token}` };
}
const byEmail = (email: string) => signedIn({ kind: "EMAIL", lookup: KEYS.lookup(parseEmail(email)), sealed: KEYS.seal(email, ADDRESS_USE) });
/** A member who came with an outside wallet has no email address. */
const byWallet = () => {
  const wallet = Keypair.random().publicKey();
  return signedIn({ kind: "WALLET", lookup: createHash("sha256").update(wallet).digest("hex"), address: wallet });
};
async function enrolFirst(cookie: string, device = new SoftwareAuthenticator(ORIGIN)) {
  const challenge = await http(cookie, "POST", "/v1/account/passkeys/challenge", { role: "OWNER" });
  const attestation = device.register(challenge.body.publicKey);
  return http(cookie, "POST", "/v1/account/passkeys", { challengeId: challenge.body.challengeId, credential: { type: "REGISTRATION", ...attestation } });
}

const submit = (member: Member, operation: AccountOperation) =>
  http(member.cookie, "POST", `/v1/account/operations/${operation.operationId}/signature`, member.device.get(operation.credentialId, operation.signingPayload));

/** A member with an account on the fixture ledger, one passkey, and a second one stored and waiting. */
async function waitingSecond(email: string | null = address()) {
  const member = await signUp(server.http, "Mei");
  if (email) await giveEmail(member.userId, email);
  const deployed = await http(member.cookie, "POST", "/v1/account/deployment");
  expect([deployed.status, deployed.body.error]).toEqual([200, undefined]);
  const phone = new SoftwareAuthenticator(ORIGIN);
  const second = await addPasskey(server.http, member, "RECOVERY", phone);
  const account = (await http(member.cookie, "GET", "/v1/account")).body.smartAccount as string;
  const prepare = async () => (await http(member.cookie, "POST", "/v1/account/recovery", { signerCredentialId: member.passkey, addCredentialId: second })).body as AccountOperation;
  return { member, phone, second, account, prepare, email };
}
async function twoOnChain(email: string | null = address()) {
  const m = await waitingSecond(email);
  expect((await submit(m.member, await m.prepare())).body.transaction.finality).toBe("CONFIRMED");
  return m;
}
/** The rule of a passkey leaves the ledger without this server having a part in it. */
const removeOutside = (account: string, keep: number[]) => { const found = chain.contracts.get(account)!; found.rules = found.rules.filter((r) => keep.includes(r.id)); };
const sync = (m: { member: Member; account: string }) => syncAccount({ pool: db.pool, client: client(), webauthnVerifier: WEBAUTHN }, m.member.userId, m.account);

/** Fails every commit that touched `credentials`, after everything in the transaction has been written. */
async function failingCommits(run: () => Promise<void>) {
  await db.pool.query(`CREATE FUNCTION fail_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FIXTURE commit fails'; END $$`);
  await db.pool.query("CREATE CONSTRAINT TRIGGER fail_commit AFTER INSERT OR UPDATE ON credentials DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_commit()");
  try { await run(); } finally {
    await db.pool.query("DROP TRIGGER fail_commit ON credentials");
    await db.pool.query("DROP FUNCTION fail_commit()");
  }
}

/** The outbox worker with a sender that answers as told and keeps what it was given. */
function sender(answer: () => EmailSendResult = () => ({ state: "ACCEPTED", providerMessageId: randomBytes(8).toString("hex") })) {
  const sent: EmailSendInput[] = [];
  // A second ahead: the database's clock dates a new row, and may run a few milliseconds before this one.
  let ahead = 1000;
  const worker = createEmailOutboxWorker({
    pool: db.pool, keys: KEYS, now: () => Date.now() + ahead,
    adapter: { send: async (input) => { sent.push(input); return answer(); } },
  });
  return { sent, tick: () => worker.tick(), now: () => Date.now() + ahead, later: (ms: number) => { ahead += ms; } };
}

describe("the first passkey", () => {
  it("sends one notice to the confirmed address, and a second try that is refused sends none", async () => {
    const member = await byEmail("first@example.com");
    expect((await enrolFirst(member.cookie)).status).toBe(200);
    expect(await queued()).toEqual(["PASSKEY_FIRST first@example.com"]);
    // The member has one now, so the same session cannot make another without it.
    expect((await enrolFirst(member.cookie)).status).not.toBe(200);
    expect(await queued()).toEqual(["PASSKEY_FIRST first@example.com"]);
  });

  it("sends none when the enrolment is refused", async () => {
    const member = await byEmail("late@example.com");
    await db.pool.query("UPDATE step_ups SET expires_at = clock_timestamp() - interval '1 second' WHERE user_id = $1", [member.userId]);
    expect((await enrolFirst(member.cookie)).body.error.code).toBe("CONFIRMATION_REQUIRED");
    expect(await queued()).toEqual([]);
  });

  it("leaves no notice when storing the passkey is rolled back", async () => {
    const member = await byEmail("back@example.com");
    await failingCommits(async () => { expect((await enrolFirst(member.cookie)).status).toBeGreaterThanOrEqual(500); });
    expect((await db.pool.query("SELECT 1 FROM credentials WHERE user_id = $1", [member.userId])).rowCount).toBe(0);
    expect(await queued()).toEqual([]);
  });

  it("works for a member without an email address, who gets nothing", async () => {
    const member = await byWallet();
    expect((await enrolFirst(member.cookie)).status).toBe(200);
    expect(await queued()).toEqual([]);
  });
});

describe("a second passkey", () => {
  it("is told only once the ledger holds it, and once however often the ledger is read", async () => {
    const m = await waitingSecond();
    // Stored, then prepared, then signed with an answer that is not the passkey's: nothing has happened yet.
    expect(await queued()).toEqual([]);
    const operation = await m.prepare();
    await follow();
    const forged = new SoftwareAuthenticator(ORIGIN);
    forged.register((await http(m.member.cookie, "POST", "/v1/account/passkeys/challenge", { role: "RECOVERY" })).body.publicKey);
    expect((await http(m.member.cookie, "POST", `/v1/account/operations/${operation.operationId}/signature`,
      m.phone.get(m.second, operation.signingPayload))).status).not.toBe(200);
    expect(await queued()).toEqual([]);
    expect((await submit(m.member, operation)).body.transaction.finality).toBe("CONFIRMED");
    expect(await queued()).toEqual([`PASSKEY_ADDED ${m.email}`]);
    await http(m.member.cookie, "GET", "/v1/account/passkeys");
    await follow();
    await sync(m);
    expect(await queued()).toEqual([`PASSKEY_ADDED ${m.email}`]);
  });

  it("leaves no notice when recording it is rolled back, and one when it is recorded later", async () => {
    const m = await waitingSecond();
    const found = chain.contracts.get(m.account)!;
    const kept = [...found.rules];
    expect((await submit(m.member, await m.prepare())).body.transaction.finality).toBe("CONFIRMED");
    // Put the database back to before it saw the new rule.
    await db.pool.query("UPDATE credentials SET revoked_at = now() WHERE credential_id = $1", [m.second]);
    await db.pool.query("DELETE FROM email_outbox");
    expect(found.rules.length).toBe(kept.length + 1);
    await failingCommits(async () => { await expect(sync(m)).rejects.toThrow("FIXTURE commit fails"); });
    expect(await queued()).toEqual([]);
    await sync(m);
    expect(await queued()).toEqual([`PASSKEY_ADDED ${m.email}`]);
  });

  it("changes as before for a member without an email address", async () => {
    const m = await twoOnChain(null);
    expect((await http(m.member.cookie, "GET", "/v1/account/passkeys")).body.passkeys.map((p: { ruleId: number | null }) => p.ruleId === null)).toEqual([false, false]);
    expect(await queued()).toEqual([]);
  });

  it("goes to nobody when the email address was removed before the ledger showed it", async () => {
    const m = await waitingSecond();
    const operation = await m.prepare();
    await takeEmail(m.member.userId);
    expect((await submit(m.member, operation)).body.transaction.finality).toBe("CONFIRMED");
    expect(await queued()).toEqual([]);
  });

  it("goes to the address of that moment, though the address is removed before it is sent", async () => {
    await twoOnChain("then@example.com").then((m) => takeEmail(m.member.userId));
    const s = sender();
    await s.tick();
    expect(s.sent.map((e) => [e.template, e.recipient])).toEqual([["PASSKEY_ADDED", "then@example.com"]]);
  });
});

describe("replacing a passkey", () => {
  it("tells of the third passkey, then of the one removed, each once", async () => {
    const m = await twoOnChain();
    await db.pool.query("DELETE FROM email_outbox");
    const tablet = new SoftwareAuthenticator(ORIGIN);
    const third = await addPasskey(server.http, m.member, "OWNER", tablet);
    const step = async () => (await http(m.member.cookie, "POST", "/v1/account/rotation",
      { signerCredentialId: m.member.passkey, oldCredentialId: m.second, replacementCredentialId: third })).body.operation as AccountOperation;
    expect((await submit(m.member, await step())).body.transaction.finality).toBe("CONFIRMED");
    expect(await queued()).toEqual([`PASSKEY_THIRD ${m.email}`]);
    expect((await submit(m.member, await step())).body.transaction.finality).toBe("CONFIRMED");
    expect(await queued()).toEqual([`PASSKEY_THIRD ${m.email}`, `PASSKEY_REMOVED ${m.email}`]);
    await follow();
    await sync(m);
    expect(await queued()).toHaveLength(2);
  });
});

describe("a passkey removed outside this server", () => {
  it("is told once when several readers see it at the same moment", async () => {
    const m = await twoOnChain();
    await db.pool.query("DELETE FROM email_outbox");
    removeOutside(m.account, [0]);
    await Promise.all([sync(m), sync(m), sync(m), follow(), follow()]);
    expect(await queued()).toEqual([`PASSKEY_REMOVED ${m.email}`]);
    await sync(m);
    expect(await queued()).toHaveLength(1);
  });
});

describe("an answer from a ledger server that lags", () => {
  const rows = async (userId: string) => (await db.pool.query<{ working: boolean; removed: boolean }>(
    "SELECT revoked_at IS NULL AS working, removed_at IS NOT NULL AS removed FROM credentials WHERE user_id = $1 ORDER BY created_at", [userId])).rows;
  const signedIn = async (cookie: string) => (await http(cookie, "GET", "/v1/auth/session")).status;
  afterEach(() => { chain.readLag = 0; });

  it("records no removal, ends no session and sends nothing, nor brings a removed passkey back", async () => {
    const m = await twoOnChain();
    await sync(m);
    await db.pool.query("DELETE FROM email_outbox");
    const found = chain.contracts.get(m.account)!;
    const both = found.rules;

    // As the account was before the second passkey, from a node that is still there.
    found.rules = both.slice(0, 1);
    chain.readLag = 5;
    await sync(m);
    expect(await rows(m.member.userId)).toEqual([{ working: true, removed: false }, { working: true, removed: false }]);
    expect(await signedIn(m.member.cookie)).toBe(200);
    expect(await queued()).toEqual([]);

    // The same answer from the present is a removal.
    chain.readLag = 0;
    await sync(m);
    expect((await rows(m.member.userId))[1]).toEqual({ working: false, removed: true });
    expect(await signedIn(m.member.cookie)).toBe(401);
    expect(await queued()).toEqual([`PASSKEY_REMOVED ${m.email}`]);

    found.rules = both;
    chain.readLag = 5;
    await sync(m);
    expect((await rows(m.member.userId))[1]).toEqual({ working: false, removed: true });
    expect(await queued()).toHaveLength(1);
  });
});

describe("an answer that names no ledger", () => {
  afterEach(() => { chain.readLag = 0; });

  it("records nothing, and the removal is recorded by the next answer that does", async () => {
    const m = await twoOnChain();
    await db.pool.query("DELETE FROM email_outbox");
    const removed = async () => (await db.pool.query("SELECT 1 FROM credentials WHERE user_id = $1 AND removed_at IS NOT NULL", [m.member.userId])).rowCount;
    removeOutside(m.account, [0]);
    // The fixture's answers then carry no number.
    chain.readLag = Number.NaN;
    await expect(sync(m)).rejects.toMatchObject({ code: "READ_UNAVAILABLE" });
    expect([await removed(), await queued()]).toEqual([0, []]);
    chain.readLag = 0;
    await sync(m);
    expect([await removed(), await queued()]).toEqual([1, [`PASSKEY_REMOVED ${m.email}`]]);
  });
});

/** Ticks until the row ends or a day of the worker's clock has passed, always moving to when it is next due. */
async function untilSettled(s: ReturnType<typeof sender>) {
  const pauses: number[] = [];
  for (let turn = 0; turn < 500; turn++) {
    await s.tick();
    const row = (await db.pool.query<{ state: string; next_at: Date }>("SELECT state, next_at FROM email_outbox")).rows[0]!;
    if (!["PENDING", "UNKNOWN"].includes(row.state)) return { state: row.state, pauses };
    const wait = row.next_at.getTime() - s.now();
    pauses.push(Math.round(wait / 1000));
    s.later(wait);
  }
  throw new Error("the row never ended");
}

describe("a sender that stays down", () => {
  const queue = async () => {
    const m = await signUp(server.http, "Out");
    await giveEmail(m.userId, address());
    await withTransaction(db.pool, (tx) => queuePasskeyNotice(tx, m.userId, "PASSKEY_REMOVED"));
  };

  it("is tried with growing pauses until the notice's day is over, then given up", async () => {
    await queue();
    const s = sender(() => ({ state: "RETRYABLE", retryAfterSeconds: 1 }));
    const { state, pauses } = await untilSettled(s);
    expect(state).toBe("DROPPED");
    expect(pauses.slice(0, 4)).toEqual([2, 4, 8, 16]);
    expect(Math.max(...pauses)).toBe(900);
    // A day of quarter hours, and nothing like a loop.
    expect(s.sent.length).toBeGreaterThan(90);
    expect(s.sent.length).toBeLessThan(120);
    await s.tick();
    expect((await db.pool.query("SELECT sealed FROM email_outbox")).rows).toEqual([{ sealed: null }]);
  });

  it("still gets the notice hours later, and gives up at once on a refusal for good", async () => {
    await queue();
    let up = false;
    const s = sender(() => (up ? { state: "ACCEPTED", providerMessageId: "late" } : { state: "UNKNOWN" }));
    for (let turn = 0; turn < 30; turn++) { await s.tick(); s.later(901_000); }
    up = true;
    await s.tick();
    expect((await db.pool.query("SELECT state, attempts FROM email_outbox")).rows).toEqual([{ state: "ACCEPTED", attempts: 31 }]);

    await db.pool.query("DELETE FROM email_outbox");
    await queue();
    const refused = sender(() => ({ state: "TERMINAL", reasonCode: "REJECTED" }));
    await refused.tick();
    expect((await db.pool.query("SELECT state, attempts FROM email_outbox")).rows).toEqual([{ state: "FAILED", attempts: 1 }]);
  });

  it("lets a code go out ahead of the notices that wait", async () => {
    for (let n = 0; n < 12; n++) await queue();
    await db.pool.query("UPDATE email_outbox SET next_at = now() - interval '1 hour'");
    const id = randomUUID();
    await db.pool.query("INSERT INTO email_outbox (id, template, sealed, state, expires_at) VALUES ($1,'CODE',$2,'PENDING', now() + interval '5 minutes')",
      [id, KEYS.seal(JSON.stringify({ to: "code@example.com", code: "123456" }), outboxUse(id))]);
    const s = sender();
    await s.tick();
    expect(s.sent[0]!.template).toBe("CODE");
  });
});

describe("sending", () => {
  it("never holds up the change, keeps the notice while the sender is down, and sends it once", async () => {
    let up = false;
    const s = sender(() => (up ? { state: "ACCEPTED", providerMessageId: "one" } : { state: "RETRYABLE" }));
    const m = await twoOnChain();
    await s.tick();
    expect((await db.pool.query("SELECT state, attempts FROM email_outbox")).rows).toEqual([{ state: "PENDING", attempts: 1 }]);
    up = true;
    s.later(120_000);
    await s.tick();
    await s.tick();
    expect(s.sent.map((e) => [e.recipient, e.subject, e.idempotencyKey])).toEqual([
      [m.email, "A passkey was added to your Sync account", s.sent[0]!.idempotencyKey],
      [m.email, "A passkey was added to your Sync account", s.sent[0]!.idempotencyKey],
    ]);
    expect((await db.pool.query("SELECT state, sealed FROM email_outbox")).rows).toEqual([{ state: "ACCEPTED", sealed: null }]);
  });
});

describe("limits", () => {
  const member = async () => {
    const m = await signUp(server.http, "Lim");
    const email = address();
    await giveEmail(m.userId, email);
    return { userId: m.userId, email };
  };
  const write = (userId: string) => withTransaction(db.pool, (tx) => queuePasskeyNotice(tx, userId, "PASSKEY_REMOVED"));

  it("stops one member's notices at the day's cap, even when written at once, and lets them on the next day", async () => {
    const { userId } = await member();
    await Promise.all(Array.from({ length: PASSKEY_NOTICES_PER_DAY + 5 }, () => write(userId)));
    expect(await queued()).toHaveLength(PASSKEY_NOTICES_PER_DAY);
    await write((await member()).userId);
    expect(await queued()).toHaveLength(PASSKEY_NOTICES_PER_DAY + 1);
    await db.pool.query("UPDATE login_usage SET at = at - interval '25 hours' WHERE bucket = 'passkey_notice' AND subject = $1",
      [createHash("sha256").update(`passkey-notice:${userId}`).digest("hex")]);
    await write(userId);
    expect(await queued()).toHaveLength(PASSKEY_NOTICES_PER_DAY + 2);
  });

  it("is not crowded out by a day whose emails for codes are used up", async () => {
    const { userId, email } = await member();
    await db.pool.query("INSERT INTO login_usage (bucket, subject) SELECT 'email_service_send', $1 FROM generate_series(1, 5000)",
      [createHash("sha256").update("global:email").digest("hex")]);
    await write(userId);
    expect(await queued()).toEqual([`PASSKEY_REMOVED ${email}`]);
  });
});

// Last, because a transaction that is never heard of keeps the sponsor's one sequence lane busy.
describe("an unfinished change", () => {
  it("is not told when the change never reaches the ledger", async () => {
    const m = await waitingSecond();
    const operation = await m.prepare();
    chain.send = "DROP";
    await submit(m.member, operation);
    await follow();
    await sync(m);
    expect(await queued()).toEqual([]);
  });
});
