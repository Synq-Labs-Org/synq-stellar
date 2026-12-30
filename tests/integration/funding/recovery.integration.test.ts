/** LOCAL_UNIT fixtures (see support.ts) on real Postgres. The LOCAL_UPSTREAM run is local-upstream.integration.test.ts. */
import { generatePrivateKey, keccak256, Keypair, privateKeyToAccount } from "../../../packages/funding/test/deps.ts";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPipeline, keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { FixtureRpc } from "../../../packages/chain-stellar/test/fixtures.ts";
import { createExecutionStore } from "../../../packages/ledger/src/index.ts";
import { createFunding, createStellarPort, type Funding } from "../../../packages/funding/src/index.ts";
import { STELLAR, type EvmCall, type Hex } from "../../../plugins/cctp/src/index.ts";
import { contract, database, deposited, Fixture, fields, finalized, messagesFor, NOW, readyDeposit, sourceReceipt, transferred } from "./support.ts";

let db: Awaited<ReturnType<typeof database>>;
beforeAll(async () => { db = await database(); });
afterAll(async () => { await db.drop(); });

const account = privateKeyToAccount(generatePrivateKey());
const signer = (chain: Fixture) => async (call: EvmCall): Promise<Hex> => {
  chain.countSignature();
  return account.signTransaction({ ...call, type: "eip1559", nonce: chain.signatures - 1, gas: 200_000n, maxFeePerGas: 25_000_000_000n, maxPriorityFeePerGas: 1n });
};

async function drive(f: Funding, id: string) {
  await f.confirmSource(id);
  await f.pollAttestation(id);
  await f.relayMint(id);
  await f.finalize(id);
  return f.store.get(id);
}
const rows = async (sql: string, v: unknown[]) => (await db.pool.query(sql, v)).rows;
const messages = (id: string) => rows("SELECT * FROM bridge_messages WHERE intent_id = $1", [id]);
const quarantined = (ref: string) => rows("SELECT * FROM quarantine WHERE network_ref = $1", [ref]);

async function burned() {
  const chain = new Fixture();
  const t = await readyDeposit(db, chain, "CCTP");
  await t.funding.submitBurn(t.intent.id, signer(chain));
  const sourceTx = (await t.funding.store.get(t.intent.id)).progress.sourceTx!;
  return { chain, ...t, sourceTx, ...chain.burnLanded(sourceTx, t.intent) };
}

function expectOneCredit(chain: Fixture, d: Awaited<ReturnType<Funding["store"]["get"]>>) {
  expect(d.state).toBe("CREDITED");
  expect(d.credit).toMatchObject({ atoms: 10_000_000n });
  expect(chain.events.filter((e) => e.kind === "deposited")).toHaveLength(1);
}

describe("P05-T05 recovery", () => {
  it("P05-T05 crash before burn: nothing was sent, and one burn follows", async () => {
    const chain = new Fixture();
    const { intent, funding } = await readyDeposit(db, chain, "CCTP");
    await expect(funding.submitBurn(intent.id, async () => { throw new Error("crash while signing"); })).rejects.toThrow("crash");
    expect((await funding.store.get(intent.id)).state).toBe("READY");
    expect(chain.broadcasts).toEqual([]);
    await funding.submitBurn(intent.id, signer(chain));
    expect(chain.broadcasts).toHaveLength(1);
  });

  it("P05-T05 crash after the burn bytes are stored: the same bytes are sent, never re-signed", async () => {
    for (const point of ["after_burn_persisted", "after_broadcast"] as const) {
      const chain = new Fixture();
      const t = await readyDeposit(db, chain, "CCTP");
      await expect(t.dieAt(point).submitBurn(t.intent.id, signer(chain))).rejects.toThrow(`crash ${point}`);
      const stored = (await t.funding.store.get(t.intent.id)).progress;
      expect(stored.sourceTx).toBe(keccak256(stored.signedBurn as Hex));
      await t.funding.submitBurn(t.intent.id, signer(chain));
      expect(chain.signatures).toBe(1);
      expect(new Set(chain.broadcasts)).toEqual(new Set([stored.signedBurn]));
      chain.burnLanded(stored.sourceTx!, t.intent);
      expectOneCredit(chain, await drive(t.funding, t.intent.id));
      // Once it has a receipt it is not even re-sent.
      const count = chain.broadcasts.length;
      await t.funding.submitBurn(t.intent.id, signer(chain));
      expect(chain.broadcasts).toHaveLength(count);
    }
  });

  it("traces another Stellar burn in the same source transaction that names no known intent", async () => {
    const chain = new Fixture();
    const { intent, funding } = await readyDeposit(db, chain, "CCTP");
    await funding.issueBurn(intent.id);
    const tx = `0x${"0c".repeat(32)}`;
    chain.burnLanded(tx, intent);
    const stranger = messagesFor(2_000_000n, intent.receiver!, "ee".repeat(32));
    chain.receipts.set(tx, { status: "success", logs: [...chain.receipts.get(tx)!.logs, ...sourceReceipt(stranger.source).logs] });
    await funding.recordSourceTx(intent.id, tx);
    await funding.confirmSource(intent.id);
    // A source message carries no nonce yet, so it is filed under its own digest.
    const found = await rows("SELECT reason FROM quarantine WHERE trace->>'message' = $1", [stranger.source]);
    expect(found).toEqual([{ reason: "UNKNOWN_INTENT" }]);
    expectOneCredit(chain, await drive(funding, intent.id));
  });

  it("P05-T05 wallet flow hands the burn out once", async () => {
    const chain = new Fixture();
    const { intent, funding } = await readyDeposit(db, chain, "CCTP");
    await funding.issueBurn(intent.id);
    await expect(funding.issueBurn(intent.id)).rejects.toThrow("BURN_ALREADY_ISSUED");
    await expect(funding.submitBurn(intent.id, signer(chain))).rejects.toThrow("BURN_ALREADY_ISSUED");
    expect(chain.signatures).toBe(0);
    const tx = `0x${"0a".repeat(32)}`;
    chain.burnLanded(tx, intent);
    await funding.recordSourceTx(intent.id, tx);
    await expect(funding.recordSourceTx(intent.id, `0x${"0b".repeat(32)}`)).rejects.toThrow("SOURCE_TX_CONFLICT");
    expectOneCredit(chain, await drive(funding, intent.id));
  });

  it("P05-T05 crash during attestation and duplicate attestation: one message row, one mint, one credit", async () => {
    const t = await burned();
    await t.funding.confirmSource(t.intent.id);
    t.chain.attestationAnswers.push({ status: "pending" }, { status: "rate_limited", retryAfterSeconds: 300 });
    expect((await t.funding.pollAttestation(t.intent.id)).deposit.state).toBe("ATTESTING");
    expect((await t.funding.pollAttestation(t.intent.id)).retryAfterSeconds).toBe(300);
    await expect(t.dieAt("after_attestation_claimed").pollAttestation(t.intent.id)).rejects.toThrow("crash");
    await Promise.all([t.funding.pollAttestation(t.intent.id), t.funding.pollAttestation(t.intent.id)]);
    expect(await messages(t.intent.id)).toHaveLength(1);
    expectOneCredit(t.chain, await drive(t.funding, t.intent.id));
    expect(t.chain.executed.map((a) => a.fn)).toEqual(["mint_and_forward", "finalize"]);
  });

  it("P05-T05 crash after mint and after finalize", async () => {
    const t = await burned();
    await t.funding.confirmSource(t.intent.id);
    await t.funding.pollAttestation(t.intent.id);
    await expect(t.dieAt("after_mint_sent").relayMint(t.intent.id)).rejects.toThrow("crash");
    const resumed = await t.funding.relayMint(t.intent.id);
    expect(resumed.state).toBe("DEST_CONFIRMED");
    // The mint that was sent before the crash is still the destination proof.
    expect(resumed.progress.destinationTx).toBeDefined();
    expect((await messages(t.intent.id))[0]!.destination_tx).toBe(resumed.progress.destinationTx);
    await expect(t.dieAt("after_finalize_sent").finalize(t.intent.id)).rejects.toThrow("crash");
    expect((await t.funding.store.get(t.intent.id)).state).toBe("DEST_CONFIRMED");
    expectOneCredit(t.chain, await t.funding.finalize(t.intent.id));
    expectOneCredit(t.chain, await drive(t.funding, t.intent.id));
    expect(t.chain.executed.map((a) => a.fn)).toEqual(["mint_and_forward", "finalize"]);
  });

  it("P05-T05 a mint and a finalize relayed by a third party are accepted", async () => {
    const t = await burned();
    await t.funding.confirmSource(t.intent.id);
    await t.funding.pollAttestation(t.intent.id);
    t.chain.mint(t.attested);
    expect((await t.funding.relayMint(t.intent.id)).state).toBe("DEST_CONFIRMED");
    t.chain.finalizeReceiver(t.intent.receiver!);
    expectOneCredit(t.chain, await t.funding.finalize(t.intent.id));
    expect(t.chain.executed).toEqual([]);
  });

  it("P05-T05 a second mint attempt follows only a finished failure", async () => {
    const t = await burned();
    await t.funding.confirmSource(t.intent.id);
    await t.funding.pollAttestation(t.intent.id);
    const failing = createFunding(db.pool, { ...t.chain.ports(), stellar: { ...t.chain.ports().stellar, execute: async () => ({ state: "UNKNOWN", txHash: "00".repeat(32) }) } });
    expect(await failing.relayMint(t.intent.id)).toMatchObject({ state: "DEST_SUBMITTED", flags: ["UNKNOWN"] });
    expect((await failing.store.get(t.intent.id)).progress.mintAttempt).toBeUndefined();
    const rejected = createFunding(db.pool, { ...t.chain.ports(), stellar: { ...t.chain.ports().stellar, execute: async () => ({ state: "FAILED", txHash: null }) } });
    await rejected.relayMint(t.intent.id);
    expect((await t.funding.store.get(t.intent.id)).progress.mintAttempt).toBe(1);
    expectOneCredit(t.chain, await drive(t.funding, t.intent.id));
    expect(t.chain.executed[0]!.actionKey).toMatch(/:1$/);
  });

  it("P05-T05 an expired intent after the burn is delivered, not credited, and recovered", async () => {
    const t = await burned();
    t.chain.now = t.intent.expiresAt + 1;
    const d = await drive(t.funding, t.intent.id);
    expect(d).toMatchObject({ state: "DEST_CONFIRMED", credit: null, flags: ["EXPIRED_POST_BURN"] });
    const after = await t.funding.recover(t.intent.id);
    expect(after.progress.recoveredAtoms).toBe("10000000");
    await t.funding.recover(t.intent.id);
    expect(t.chain.executed.map((a) => a.fn)).toEqual(["mint_and_forward", "recover"]);
  });

  it("P05-T05 the database refuses a second intent for one (source domain, nonce)", async () => {
    const t = await burned();
    await drive(t.funding, t.intent.id);
    const [row] = await messages(t.intent.id);
    const claim = { sourceDomain: 26, nonce: row.nonce as string, intentId: "ff".repeat(32), sourceTx: `0x${"01".repeat(32)}`, messageHash: "02".repeat(32), amountAtoms: 1n, feeAtoms: 0n };
    expect(await t.funding.store.claimMessage(claim)).toBeNull();
    expect(await messages(t.intent.id)).toHaveLength(1);
  });

  it("P05-T05 a source transaction of another intent is quarantined, not adopted", async () => {
    const other = await burned();
    const chain = other.chain;
    const t = await readyDeposit(db, chain, "CCTP");
    await t.funding.issueBurn(t.intent.id);
    await t.funding.recordSourceTx(t.intent.id, other.sourceTx);
    expect(await t.funding.confirmSource(t.intent.id)).toMatchObject({ state: "SOURCE_SUBMITTED", flags: ["QUARANTINED"] });
    expect(await quarantined(`arc:${other.sourceTx}`)).toHaveLength(1);
    // The right hash can still be recorded afterwards.
    const own = `0x${"0c".repeat(32)}`;
    chain.burnLanded(own, t.intent);
    await t.funding.recordSourceTx(t.intent.id, own);
    expect(await drive(t.funding, t.intent.id)).toMatchObject({ state: "CREDITED", flags: [] });
  });
});

describe("routes and intent", () => {
  it("native: credit only from the vault event in the member's own deposit transaction", async () => {
    const chain = new Fixture();
    const { intent, funding } = await readyDeposit(db, chain, "NATIVE");
    const tx = "3c".repeat(32);
    await funding.recordDepositTx(intent.id, tx);
    // Same member and amount in another transaction, or from another vault, is not this deposit.
    chain.events.push(deposited(intent.vault, "4d".repeat(32), intent.member, intent.amount, 5n), deposited(contract(), tx, intent.member, intent.amount, 5n));
    expect((await funding.confirmCredit(intent.id)).credit).toBeNull();
    chain.events.push(deposited(intent.vault, tx, intent.member, intent.amount, 5n));
    expect((await funding.confirmCredit(intent.id)).credit).toMatchObject({ txHash: tx, shares: 5n });
    expect((await funding.confirmCredit(intent.id)).state).toBe("CREDITED");
  });

  it("a receiver event without the vault's event credits nothing", async () => {
    const chain = new Fixture();
    const { intent, funding } = await readyDeposit(db, chain, "CCTP");
    chain.events.push(finalized(intent.receiver!, "5e".repeat(32), intent.id, intent.amount, intent.amount));
    expect((await funding.confirmCredit(intent.id)).credit).toBeNull();
  });

  it("referenced: the muxed id at the intent's own receiver identifies it; anything else is quarantined", async () => {
    const chain = new Fixture();
    const { intent, funding } = await readyDeposit(db, chain, "REFERENCED");
    const from = Keypair.random().publicKey();
    const bad = [
      transferred(STELLAR.usdc, "6a".repeat(32), from, intent.receiver!, intent.amount, null),
      transferred(STELLAR.usdc, "6b".repeat(32), from, intent.receiver!, intent.amount, intent.muxId! + 1n),
      transferred(STELLAR.usdc, "6c".repeat(32), from, contract(), intent.amount, intent.muxId),
      transferred(STELLAR.usdc, "6d".repeat(32), from, intent.vault, intent.amount, null),
    ];
    await funding.observeTransfers(STELLAR.usdc, bad);
    expect((await funding.store.get(intent.id)).state).toBe("READY");
    for (const e of bad) expect(await quarantined(`stellar:${e.eventId}`)).toHaveLength(1);

    const good = transferred(STELLAR.usdc, "7a".repeat(32), from, intent.receiver!, intent.amount, intent.muxId);
    const second = transferred(STELLAR.usdc, "7b".repeat(32), from, intent.receiver!, 1n, intent.muxId);
    await funding.observeTransfers(STELLAR.usdc, [good, good, second, good]);
    expect(await quarantined(`stellar:${good.eventId}`)).toHaveLength(0);
    expect(await quarantined(`stellar:${second.eventId}`)).toHaveLength(1);
    expect((await funding.store.get(intent.id)).state).toBe("DEST_CONFIRMED");
    chain.balances.set(intent.receiver!, intent.amount);
    expectOneCredit(chain, await funding.finalize(intent.id));
  });

  it("is deterministic and immutable, and a changed row is refused", async () => {
    const funding = createFunding(db.pool, new Fixture().ports());
    const f = fields(db, "CCTP");
    const [a, b] = await Promise.all([funding.createDeposit(f), funding.createDeposit(f)]);
    expect(a.intent.id).toBe(b.intent.id);
    expect(Object.isFrozen(a.intent)).toBe(true);
    for (const change of [{ member: contract() }, { amount: 20_000_000n }, { recovery: contract() }, { minShares: 2n }]) {
      expect((await funding.createDeposit({ ...f, ...change, receiver: contract() })).intent.id).not.toBe(a.intent.id);
    }
    await expect(funding.createDeposit({ ...f, minShares: 3n })).rejects.toThrow("INTENT_CONFLICT"); // receiver already taken
    await expect(funding.createDeposit({ ...f, amount: 10_000_001n })).rejects.toThrow("AMOUNT_HAS_CCTP_DUST");
    await expect(funding.createDeposit({ ...f, receiver: "WCEWWBSY2Y2EJMKJR25HRXIX7JVNVA77TB66F56F5MILGYUJZFPRYAAAAAAAAAAAFLDG6" })).rejects.toThrow("INTENT_INVALID");
    await db.pool.query("UPDATE deposit_intents SET expected_atoms = 999 WHERE id = $1", [a.intent.id]);
    await expect(funding.store.get(a.intent.id)).rejects.toThrow("INTENT_TAMPERED");
  });

  it("P05-T03 no burn for a disabled route, an unverified receiver or a nearly expired intent", async () => {
    const chain = new Fixture();
    const { intent, funding } = await readyDeposit(db, chain, "CCTP");
    chain.route = { enabled: false, failures: ["forwarder"] };
    await expect(funding.issueBurn(intent.id)).rejects.toThrow("CCTP_ROUTE_DISABLED");
    chain.route = { enabled: true, failures: [] };
    const good = chain.receivers.get(intent.receiver!)!;
    for (const change of [{ wasmHash: "bb".repeat(32) }, { member: contract() }, { vault: contract() }, { recovery: contract() }, { intentId: "cc".repeat(32) }]) {
      chain.receivers.set(intent.receiver!, { ...good, ...change });
      await expect(funding.issueBurn(intent.id)).rejects.toThrow("RECEIVER_NOT_READY");
    }
    chain.receivers.set(intent.receiver!, good);
    chain.now = intent.expiresAt - 60;
    await expect(funding.submitBurn(intent.id, signer(chain))).rejects.toThrow("INTENT_EXPIRING");
    expect(chain.signatures).toBe(0);
    expect(chain.now).toBeGreaterThan(NOW);
  });
});

describe("P05-T06 orphan handling", () => {
  it("P05-T06 an unbound bridge message is traced with no member guessed", async () => {
    const chain = new Fixture();
    const { intent, funding } = await readyDeposit(db, chain, "CCTP");
    const unknown = messagesFor(1_000_000n, contract(), "ee".repeat(32));
    const wrongReceiver = messagesFor(1_000_000n, contract(), intent.id);
    expect(await funding.observeMessage(unknown.attested)).toBe("QUARANTINED");
    expect(await funding.observeMessage(unknown.attested)).toBe("QUARANTINED");
    expect(await funding.observeMessage(wrongReceiver.attested)).toBe("QUARANTINED");
    expect(await funding.observeMessage(messagesFor(1_000_000n, intent.receiver!, intent.id).attested)).toBe("MATCHED");
    const [row, ...more] = await quarantined(`cctp:26:${unknown.nonce}`);
    expect(more).toEqual([]);
    expect(row).toMatchObject({ reason: "UNKNOWN_INTENT", trace: { hookTrailer: "ee".repeat(32), message: unknown.attested } });
    expect(Object.keys(row)).not.toContain("user_id");
    expect(await funding.store.get(intent.id)).toMatchObject({ state: "READY", credit: null });
    expect(sourceReceipt(unknown.source).logs).toHaveLength(1);
  });

  it("P05-T06 an unbound asset transfer is traced and changes no member's deposit", async () => {
    const chain = new Fixture();
    const { intent, funding } = await readyDeposit(db, chain, "REFERENCED");
    const deposits = () => rows("SELECT * FROM deposit_intents ORDER BY id", []);
    const before = await deposits();
    const from = Keypair.random().publicKey();
    // A real intent's reference, sent to an address that is no intent's receiver: the reference alone names nobody.
    const to = contract();
    const stray = transferred(STELLAR.usdc, "9a".repeat(32), from, to, intent.amount, intent.muxId);
    await funding.observeTransfers(STELLAR.usdc, [stray, stray]);
    const found = await quarantined(`stellar:${stray.eventId}`);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      reason: "UNKNOWN_DESTINATION_WITH_REFERENCE",
      trace: { from, to, amount: intent.amount.toString(), muxId: intent.muxId!.toString(), txHash: stray.txHash, eventId: stray.eventId, asset: STELLAR.usdc },
    });
    const columns = await rows("SELECT column_name FROM information_schema.columns WHERE table_name = $1", ["quarantine"]);
    expect(columns.map((c) => c.column_name).filter((c) => /user|member|intent|group/.test(c))).toEqual([]);
    expect(await deposits()).toEqual(before);
  });
});

describe("property: one credit under any order", () => {
  const steps = ["submit", "confirm", "poll", "relay", "finalize", "credit", "thirdMint", "thirdFinalize", "replayEvents", "recover", "crashMint", "crashFinalize", "dupTransfer"] as const;

  it("random event orders and duplicates never produce two credits", { timeout: 120_000 }, async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom(...steps), { minLength: 5, maxLength: 40 }), async (order) => {
      const t = await burned();
      const { chain, funding: f, intent } = t;
      const id = intent.id;
      let credits = 0;
      let seen: string | null = null;
      const run: Record<(typeof steps)[number], () => unknown> = {
        submit: () => f.submitBurn(id, signer(chain)),
        confirm: () => f.confirmSource(id),
        poll: () => f.pollAttestation(id),
        relay: () => f.relayMint(id),
        finalize: () => f.finalize(id),
        credit: () => Promise.all([f.confirmCredit(id), f.confirmCredit(id)]),
        thirdMint: () => chain.mint(t.attested),
        thirdFinalize: () => chain.finalizeReceiver(intent.receiver!),
        replayEvents: () => f.confirmCredit(id, [...chain.events, ...chain.events].reverse()),
        recover: () => f.recover(id),
        crashMint: () => t.dieAt("after_mint_sent").relayMint(id).catch(() => {}),
        crashFinalize: () => t.dieAt("after_finalize_sent").finalize(id).catch(() => {}),
        dupTransfer: () => f.observeTransfers(STELLAR.usdc, [transferred(STELLAR.usdc, "8a".repeat(32), STELLAR.forwarder, intent.receiver!, intent.amount, null)]),
      };
      for (const step of [...order, "confirm", "poll", "relay", "finalize", "finalize"] as const) {
        await run[step]();
        const credit = (await f.store.get(id)).credit;
        if (credit && credit.txHash !== seen) { credits++; seen = credit.txHash; }
      }
      expect(credits).toBe(1);
      expect(chain.events.filter((e) => e.kind === "deposited")).toHaveLength(1);
      expect(new Set(chain.broadcasts).size).toBe(1);
      expect(await messages(id)).toHaveLength(1);
    }), { numRuns: Number(process.env.FUNDING_PROPERTY_RUNS ?? 40) });
  });
});

describe("stellar adapter over the chain-stellar pipeline", () => {
  it("P05-T05 one action key is one submitted transaction", async () => {
    const rpc = new FixtureRpc();
    const source = Keypair.random();
    const client = rpc.client();
    const pipeline = createPipeline({ client, store: createExecutionStore(db.pool), envelopeSigner: keypairEnvelopeSigner(source), poll: { attempts: 2, intervalMs: 1 } });
    const port = createStellarPort({ client, pipeline, source: source.publicKey(), maxFeeStroops: 100_000n, db: db.pool });
    const action = { actionKey: "receiver-finalize:fixture:0", kind: "RECEIVER_FINALIZE" as const, groupId: db.groupId, contract: contract(), fn: "finalize", args: [] };
    const first = await port.execute(action);
    const second = await port.execute(action);
    expect(first.state).toBe("CONFIRMED");
    expect(second.txHash).toBe(first.txHash);
    expect(rpc.sent).toHaveLength(1);
    // What a restart asks for: the hash of a confirmed send under that key, and nothing for any other.
    expect(await port.confirmedTx!(action.actionKey)).toBe(first.txHash);
    expect(await port.confirmedTx!("receiver-finalize:fixture:1")).toBeNull();
  });
});
