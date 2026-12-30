/**
 * LOCAL_UNIT on a real database. Money leaving for another chain against stand-ins for the passkey, the sponsor, Circle
 * and both chains: what happens on a replay, a changed message, a lost answer and a restart. Nothing here is live proof.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import { createDepartureFollower } from "@sync-stellar/funding";
import { FORWARD_HOOK, STELLAR, contractBytes32, type Attestation } from "@sync-stellar/plugin-cctp";
import { createUser } from "../../test/support.ts";
import { temporaryDatabase } from "../../../../packages/ledger/test/db.ts";
import { createDeparturesPort, type DeparturesDeps } from "./service.ts";

const NETWORK = "ab".repeat(32);
const RECIPIENT = "0x7EbFd8d7893037bb192c2160bC3EAaCBADBBF9ac";
const ATOMS = "50000000";
const FEE = 600_000n;

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
beforeAll(async () => { db = await temporaryDatabase(); });
afterAll(async () => { await db.drop(); });

const contract = () => StrKey.encodeContract(randomBytes(32));
const word = (hex: string) => hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");
const n = (value: bigint | number, bytes: number) => BigInt(value).toString(16).padStart(bytes * 2, "0");

/** An attested message as Circle would give it for these terms, with anything about it changed. */
function message(account: string, over: Partial<Record<string, string | bigint | number>> = {}): `0x${string}` {
  const f = {
    sourceDomain: 27, destinationDomain: 6, nonce: randomBytes(32).toString("hex"), recipient: RECIPIENT,
    amount: BigInt(ATOMS) / 10n, maxFee: FEE / 10n, feeExecuted: FEE / 10n, sender: account, hook: FORWARD_HOOK, ...over,
  };
  return `0x${n(1, 4)}${n(f.sourceDomain as number, 4)}${n(f.destinationDomain as number, 4)}${f.nonce}${word(contractBytes32(STELLAR.tokenMessengerMinter))}${
    word("0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA")}${"00".repeat(32)}${n(2000, 4)}${n(2000, 4)}${n(1, 4)}${word(contractBytes32(STELLAR.usdc))}${
    word(f.recipient as string)}${n(f.amount as bigint, 32)}${word(contractBytes32(f.sender as string))}${n(f.maxFee as bigint, 32)}${
    n(f.feeExecuted as bigint, 32)}${n(0, 32)}${(f.hook as string).slice(2)}`;
}

/** Everything outside the database, shared by every "process" that looks at it. */
function world() {
  return {
    account: contract(), balance: BigInt(ATOMS) * 10n, allowance: 0n, ledger: 1000, fee: FEE, floor: FEE, open: true, pinned: true,
    iris: { status: "pending" } as Attestation, irisDown: false, minted: false, chainDown: false,
    sent: [] as { fn: string; key: string }[],
    /** What the next send does: lands, is refused before it, or goes out with its answer lost. */
    next: "lands" as "lands" | "refused" | "asleep" | "lost" | "crash",
  };
}
type World = ReturnType<typeof world>;

async function person(name: string) {
  return { userId: await createUser(db.pool, name) };
}

async function process_(w: World, userId: string) {
  const prepared = new Map<string, string>();
  const follower = createDepartureFollower({
    pool: db.pool,
    client: { network: { networkId: NETWORK }, rpc: async () => ({ getLatestLedger: async () => ({ sequence: w.ledger }) }) } as never,
    reconcile: async (id) => { await db.pool.query("UPDATE executions SET state = 'CONFIRMED' WHERE id = $1 AND state IN ('SUBMITTED','UNKNOWN')", [id]); },
    attestations: { poll: async () => { if (w.irisDown) throw new Refusal("CCTP_ATTESTATION_HTTP"); return w.iris; } },
    mints: { minted: async () => { if (w.chainDown) throw new Error("down"); return w.minted; } },
  });
  const signing: DeparturesDeps["signing"] = {
    origin: "http://localhost",
    approvals: {
      choose: async () => ({ credentialId: "cred" }) as never,
      async prepare(request) {
        const challengeId = randomUUID();
        prepared.set(challengeId, request.fn);
        return {
          challengeId, userId, account: w.account, credentialId: "cred", fn: request.fn, contract: request.contract, authDigest: "cd".repeat(32),
          expiresAt: new Date(Date.now() + 60_000).toISOString(), signatureExpirationLedger: w.ledger + 30, contextRuleId: 0, networkPassphrase: "x",
          publicKey: { rpId: "localhost", allowCredentials: [] }, unsignedEntry: ENTRY,
        } as never;
      },
      check: async (_approval, assertion) => { if (assertion.signature !== "good") throw new Refusal("SIGNATURE_INVALID"); },
      complete: async (approval) => ({ requestKey: approval.challengeId }) as never,
    },
    sponsorFor: (() => ({ sponsor: async () => { throw new Error("unused"); } })) as never,
    send: (async (_sponsor: unknown, approval: { challengeId: string; userId: string; fn: string }) => {
      const mode = w.next;
      w.next = "lands";
      if (mode === "refused") throw new Refusal("SIMULATION_FAILED");
      // As the sponsor leaves it when the call needs archived data: refused before anything was sent, with the keys kept.
      if (mode === "asleep") {
        await db.pool.query(`INSERT INTO executions (id, action_key, kind, state, expected, effect, denial_code) VALUES ($1,$2,'SPONSOR','REJECTED','{}','{"keys":[]}','RESTORE_NEEDED')`,
          [randomUUID(), `sponsor:${approval.userId}:${approval.challengeId}`]);
        throw new Refusal("RESTORE_NEEDED");
      }
      if (mode === "crash") throw new Error("the process stopped");
      w.sent.push({ fn: approval.fn, key: approval.challengeId });
      if (approval.fn === "approve") w.allowance = BigInt(ATOMS);
      else w.allowance = 0n;
      await db.pool.query(
        `INSERT INTO executions (id, action_key, kind, state, tx_hash, attempts, expected) VALUES ($1,$2,'SPONSOR',$3,$4,1,'{}')`,
        [randomUUID(), `sponsor:${approval.userId}:${approval.challengeId}`, mode === "lost" ? "UNKNOWN" : "CONFIRMED", randomBytes(32).toString("hex")]);
      if (mode === "lost") throw new Error("no answer");
      return {} as never;
    }) as never,
  };
  const port = createDeparturesPort({
    pool: db.pool, client: { network: { networkId: NETWORK }, rpc: async () => ({ getLatestLedger: async () => ({ sequence: w.ledger }) }) } as never,
    follower, gate: { open: () => w.open }, pinned: async () => w.pinned, ownAccount: async () => w.account, signing, fee: async (_domain, _amount, level) => level === "floor" ? w.floor : w.fee,
    holdings: { balance: async () => w.balance, allowance: async () => w.allowance },
  });
  return { port, follower };
}

/** An unsigned entry, whose calls `signingContext` counts. */
const ENTRY = new xdr.SorobanAuthorizationEntry({
  credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
    address: Address.fromString(STELLAR.usdc).toScAddress(), nonce: 1n, signatureExpirationLedger: 1, signature: xdr.ScVal.scvVoid(),
  })),
  rootInvocation: new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(STELLAR.usdc).toScAddress(), functionName: "approve", args: [],
    })),
    subInvocations: [],
  }),
}).toXdr("base64");
const good = { credentialId: "cred", clientDataJSON: "a", authenticatorData: "a", signature: "good" };

async function setup() {
  const who = await person("Sender");
  const w = world();
  const p = await process_(w, who.userId);
  const made = await p.port.create(who.userId, randomUUID(), { domain: 6, recipient: RECIPIENT, amountAtoms: ATOMS });
  return { ...who, w, p, id: made.id, made, restart: () => process_(w, who.userId) };
}
const step = async (s: Awaited<ReturnType<typeof setup>>, p = s.p) => {
  const signing = await p.port.prepare(s.userId, s.id);
  return { signing, done: await p.port.sign(s.userId, "session", s.id, { operationId: signing.operationId, signature: good }) };
};
const burns = (w: World) => w.sent.filter((x) => x.fn !== "approve").length;
const attested = (s: { w: World }, over: Parameters<typeof message>[1] = {}) => {
  const hex = message(s.w.account, over);
  s.w.iris = { status: "complete", messages: [{ message: hex, attestation: "0xab" }] };
};

describe("money leaving for another chain", () => {
  it("says what leaves, the most taken and what arrives before anything is signed", async () => {
    const { made, w } = await setup();
    expect(made).toMatchObject({ state: "APPROVE", amountAtoms: ATOMS, feeAtoms: "600000", arrivesAtoms: "49400000", feeFinal: false, recipient: RECIPIENT, manual: null });
    expect(w.sent).toEqual([]);
  });

  it("refuses an address with a wrong checksum, the zero address, Circle's contracts and too little", async () => {
    const { userId } = await person("Sender");
    const { port } = await process_(world(), userId);
    for (const recipient of [RECIPIENT.toLowerCase(), `0x${"00".repeat(20)}`, "0x036CbD53842c5426634e7929541eC2318f3dCF7e", "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA"]) {
      await expect(port.create(userId, randomUUID(), { domain: 6, recipient, amountAtoms: ATOMS })).rejects.toBeInstanceOf(Refusal);
    }
    await expect(port.create(userId, randomUUID(), { domain: 6, recipient: RECIPIENT, amountAtoms: "600009" })).rejects.toBeInstanceOf(Refusal);
  });

  it("cuts to six decimals and leaves the rest where it is", async () => {
    const { userId } = await person("Sender");
    const { port } = await process_(world(), userId);
    expect(await port.create(userId, randomUUID(), { domain: 6, recipient: RECIPIENT, amountAtoms: "50000007" })).toMatchObject({ amountAtoms: ATOMS });
  });

  it("finds the same transfer for the same key, and refuses that key for another", async () => {
    const { userId } = await person("Sender");
    const { port } = await process_(world(), userId);
    const key = randomUUID();
    const input = { domain: 6, recipient: RECIPIENT, amountAtoms: ATOMS };
    const [a, b] = await Promise.all([port.create(userId, key, input), port.create(userId, key, input)]);
    expect(a.id).toBe(b.id);
    await expect(port.create(userId, key, { ...input, amountAtoms: "70000000" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("is nobody else's to see, sign or follow", async () => {
    const s = await setup();
    const other = await person("Other");
    for (const call of [() => s.p.port.get(other.userId, s.id), () => s.p.port.prepare(other.userId, s.id),
      () => s.p.port.sign(other.userId, "session", s.id, { operationId: randomUUID(), signature: good })]) {
      await expect(call()).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
    }
  });

  it("burns two transfers once each when the second approval replaces the first", async () => {
    const a = await setup();
    const b = await a.p.port.create(a.userId, randomUUID(), { domain: 3, recipient: RECIPIENT, amountAtoms: ATOMS });
    const second = { ...a, id: b.id };
    await step(a);
    await step(second);
    // The one allowance now standing is the second approval's; the first burn takes it.
    await step(a);
    expect((await a.p.port.prepare(a.userId, b.id)).step).toBe("APPROVE");
    await step(second);
    await step(second);
    for (const id of [a.id, b.id]) await expect(a.p.port.prepare(a.userId, id)).rejects.toMatchObject({ code: "PAYMENT_STATE" });
    expect(burns(a.w)).toBe(2);
  });

  it("sends once when two tabs sign the same step at once, for the approval and for the burn", async () => {
    const s = await setup();
    const tab = await s.restart();
    for (const sent of [1, 2]) {
      const signing = await s.p.port.prepare(s.userId, s.id);
      const input = { operationId: signing.operationId, signature: good };
      await Promise.allSettled([s.p.port.sign(s.userId, "session", s.id, input), tab.port.sign(s.userId, "session", s.id, input)]);
      expect(s.w.sent).toHaveLength(sent);
    }
    expect(burns(s.w)).toBe(1);
  });

  it("finds a send that was made before the process stopped, and sends nothing more", async () => {
    const s = await setup();
    await step(s);
    const signing = await s.p.port.prepare(s.userId, s.id);
    // Sent and on record as an execution; the row was never told.
    await db.pool.query("UPDATE departures SET state = 'BURNING', sent_operation = pending_operation, expiry_ledger = $2, pending_operation = NULL WHERE id = $1", [s.id, s.w.ledger + 30]);
    await db.pool.query("INSERT INTO executions (id, action_key, kind, state, tx_hash, attempts, expected) VALUES ($1,$2,'SPONSOR','SUBMITTED',$3,1,'{}')",
      [randomUUID(), `sponsor:${s.userId}:${signing.operationId}`, "77".repeat(32)]);
    s.w.ledger += 1000;
    expect(await (await s.restart()).port.get(s.userId, s.id)).toMatchObject({ state: "BURNED", burnTxHash: "77".repeat(32) });
    await expect(s.p.port.prepare(s.userId, s.id)).rejects.toMatchObject({ code: "PAYMENT_STATE" });
    expect(burns(s.w)).toBe(0);
  });

  it("burns once however often and however many at once it is asked", async () => {
    const s = await setup();
    await step(s);
    const signing = await s.p.port.prepare(s.userId, s.id);
    const send = () => s.p.port.sign(s.userId, "session", s.id, { operationId: signing.operationId, signature: good });
    await Promise.allSettled([send(), send(), send()]);
    await send().catch(() => {});
    expect(burns(s.w)).toBe(1);
    await expect(s.p.port.prepare(s.userId, s.id)).rejects.toMatchObject({ code: "PAYMENT_STATE" });
  });

  it("asks for the approval again where the allowance is gone", async () => {
    const s = await setup();
    await step(s);
    s.w.allowance = 0n;
    expect((await s.p.port.prepare(s.userId, s.id)).step).toBe("APPROVE");
  });

  it("signs nothing once Circle asks more than was agreed, the route closes or the code differs", async () => {
    const s = await setup();
    await step(s);
    const signing = await s.p.port.prepare(s.userId, s.id);
    const send = () => s.p.port.sign(s.userId, "session", s.id, { operationId: signing.operationId, signature: good });
    s.w.floor = FEE + 10n;
    await expect(send()).rejects.toMatchObject({ code: "PAYMENT_CHANGED" });
    s.w.floor = FEE; s.w.open = false;
    await expect(send()).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    s.w.open = true; s.w.pinned = false;
    await expect(send()).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    expect(burns(s.w)).toBe(0);
  });

  it.each(["approve", "burn"] as const)("stays at the same step when the %s meets archived data, and never asks for or spends the first approval twice", async (at) => {
    const s = await setup();
    if (at === "burn") await step(s);
    s.w.next = "asleep";
    await expect(step(s)).rejects.toMatchObject({ code: "RESTORE_NEEDED" });
    expect((await s.p.port.get(s.userId, s.id)).state).toBe(at === "approve" ? "APPROVE" : "BURN");
    // Awake again: the same step is offered, and after a wake at the burn the approval already given is used.
    const next = await s.p.port.prepare(s.userId, s.id);
    expect(next.step).toBe(at === "approve" ? "APPROVE" : "BURN");
    await s.p.port.sign(s.userId, "session", s.id, { operationId: next.operationId, signature: good });
    if (at === "approve") await step(s);
    expect([s.w.sent.filter((x) => x.fn === "approve").length, burns(s.w)]).toEqual([1, 1]);
  });

  it("can be signed again after a refusal before the send, and not after a send with a lost answer", async () => {
    const s = await setup();
    await step(s);
    s.w.next = "refused";
    await expect(step(s)).rejects.toMatchObject({ code: "SIMULATION_FAILED" });
    s.w.next = "lost";
    const { signing, done } = await step(s);
    expect(["BURNING", "BURNED"]).toContain(done.state);
    const again = await (await s.restart()).port.sign(s.userId, "session", s.id, { operationId: signing.operationId, signature: good }).catch((e: unknown) => e);
    expect(again).not.toBeInstanceOf(TypeError);
    expect(burns(s.w)).toBe(1);
  });

  it("after a stop between taking the call and sending it, waits out the signature before asking again", async () => {
    const s = await setup();
    await step(s);
    s.w.next = "crash";
    const signing = await s.p.port.prepare(s.userId, s.id);
    // The process dies inside the send: nothing was recorded, and the row stays taken.
    await db.pool.query("UPDATE departures SET state = 'BURNING', sent_operation = pending_operation, expiry_ledger = $2, pending_operation = NULL WHERE id = $1", [s.id, s.w.ledger + 30]);
    const after = await s.restart();
    expect((await after.port.get(s.userId, s.id)).state).toBe("BURNING");
    await expect(after.port.prepare(s.userId, s.id)).rejects.toMatchObject({ code: "PAYMENT_STATE" });
    expect((await after.port.sign(s.userId, "session", s.id, { operationId: signing.operationId, signature: good })).state).toBe("BURNING");
    // A node far behind, or exactly at the last ledger the signature is good in, reopens nothing.
    const now = s.w.ledger;
    for (const told of [1, now + 30]) {
      s.w.ledger = told;
      expect((await after.port.get(s.userId, s.id)).state).toBe("BURNING");
    }
    s.w.ledger = now + 31;
    expect((await after.port.get(s.userId, s.id))).toMatchObject({ state: "BURN", reason: "NOT_SENT" });
    expect(burns(s.w)).toBe(0);
  });

  it("is followed to the end across restarts, with Circle slow or down and the other chain unreadable", async () => {
    const s = await setup();
    await step(s);
    await step(s);
    const burned = async () => (await (await s.restart()).port.get(s.userId, s.id));
    expect((await burned()).state).toBe("BURNED");
    s.w.irisDown = true;
    expect((await burned()).state).toBe("BURNED");
    expect(await (await s.restart()).follower.tick()).toContain(`departure ${s.id}: UNAVAILABLE`);
    s.w.irisDown = false;
    attested(s);
    const ready = await burned();
    expect(ready).toMatchObject({ state: "ATTESTED", feeFinal: true, arrivesAtoms: "49400000", manual: { chainId: 84532 } });
    expect(ready.manual!.data.startsWith("0x57ecfd28")).toBe(true);
    s.w.chainDown = true;
    expect((await burned()).state).toBe("ATTESTED");
    s.w.chainDown = false;
    // No receipt yet, or one that was reorganised away: not arrived until the chain shows the nonce used.
    expect((await burned()).state).toBe("ATTESTED");
    s.w.minted = true;
    await (await s.restart()).follower.tick();
    expect((await burned())).toMatchObject({ state: "ARRIVED", manual: null });
    expect(burns(s.w)).toBe(1);
  });

  it("burns when the quote rose but the middle one is still covered, and can be minted by hand if nobody forwards it", async () => {
    const s = await setup();
    await step(s);
    // The high quote is now above what was signed; the middle one, asked just before the burn, is not.
    s.w.fee = FEE * 2n;
    s.w.floor = FEE;
    expect((await step(s)).done.state).toBe("BURNED");
    const hex = message(s.w.account, {});
    // Signed by Circle, and the forwarding given up.
    s.w.iris = { status: "complete", messages: [{ message: hex, attestation: "0xab", forwardState: "FAILED" }] };
    const stuck = await (await s.restart()).port.get(s.userId, s.id);
    expect(stuck).toMatchObject({ state: "ATTESTED", mintTxHash: null, reason: "NOT_FORWARDED", manual: { chainId: 84532 } });
    expect(stuck.manual!.data.startsWith("0x57ecfd28")).toBe(true);
    // Somebody sends that call: the chain says the nonce is used.
    s.w.minted = true;
    expect(await (await s.restart()).port.get(s.userId, s.id)).toMatchObject({ state: "ARRIVED", manual: null });
    expect(burns(s.w)).toBe(1);
  });

  it.each([
    ["another chain", { destinationDomain: 3 }],
    ["another source", { sourceDomain: 26 }],
    ["another recipient", { recipient: `0x${"22".repeat(20)}` }],
    ["another amount", { amount: 4_000_000n }],
    ["a higher fee", { maxFee: FEE, feeExecuted: FEE }],
    ["more taken than allowed", { feeExecuted: FEE / 10n + 1n }],
    ["another sender", { sender: contract() }],
    ["another hook", { hook: `0x${"00".repeat(32)}` }],
  ])("takes no message for %s", async (_name, change) => {
    const s = await setup();
    await step(s);
    await step(s);
    attested(s, change);
    expect(await s.p.port.get(s.userId, s.id)).toMatchObject({ state: "BURNED", reason: "CCTP_MESSAGE_MISMATCH", manual: null });
  });
});
