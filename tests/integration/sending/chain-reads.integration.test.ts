/** Deployers, reads and chores against faulty or lagging fixture RPC answers, on a real temporary Postgres. */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createContractDeployer } from "../../../apps/api/src/contract-deployer.ts";
import { createChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { createStellarPort } from "../../../packages/funding/src/index.ts";
import { Account, BASE_FEE, Keypair, TransactionBuilder } from "../../../packages/identity/test/sdk.ts";
import { createExecutionStore, readLastVersion } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { createDeploymentSponsor } from "../../../packages/sponsor/src/index.ts";
import { isNonceUsed } from "../../../workers/execution/src/chain.ts";
import { watchTransfers } from "../../../workers/workflow/src/dispatch.ts";
import { fixtureContract, LocalChain } from "../identity-api/local-chain.ts";

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
beforeAll(async () => { db = await temporaryDatabase(); }, 60_000);
afterAll(async () => { await db.drop(); }, 60_000);

const PASSPHRASE = "Test SDF Network ; September 2015";
const fixture = await new LocalChain().client().rpc();
const clientWith = (over: Partial<RpcPort>) => createChainClient({ rpcUrl: "https://fixture.invalid", server: { ...fixture, ...over } });

describe("an answer without the expected shape", () => {
  const client = clientWith({ getLedgerEntries: (async () => ({ entries: [] })) as unknown as RpcPort["getLedgerEntries"] });

  it("is not read as an unused nonce, an unproposed version or an uncredited deposit", async () => {
    const contract = fixtureContract("authority");
    const refused = { code: "READ_FAILED" };
    await expect(isNonceUsed(client, contract, Keypair.random().publicKey(), "11".repeat(32))).rejects.toMatchObject(refused);
    await expect(readLastVersion(client, contract)).rejects.toMatchObject(refused);
    const port = createStellarPort({ client, pipeline: undefined as never, source: "G", maxFeeStroops: 0n, db: db.pool });
    const intent = { id: "22".repeat(32), route: "NATIVE", vault: contract, member: fixtureContract("member"), receiver: null };
    await expect(port.deposited(intent as never)).rejects.toMatchObject(refused);
  });
});

describe("a node behind an intent's expiry", () => {
  const intent = { id: "22".repeat(32), route: "NATIVE", vault: fixtureContract("vault"), member: fixtureContract("member"), receiver: null, expiresAt: 1_000 };
  const port = (closeTime: number) => createStellarPort({
    client: clientWith({
      getLedgerEntries: (async () => ({ latestLedger: 10, entries: [] })) as unknown as RpcPort["getLedgerEntries"],
      getLatestLedger: (async () => ({ id: "F", sequence: 10, closeTime: String(closeTime) })) as unknown as RpcPort["getLatestLedger"],
    }), pipeline: undefined as never, source: "G", maxFeeStroops: 0n, db: db.pool,
  });

  it("is not believed that the deposit never happened", async () => {
    // The vault still accepts a deposit in the ledger that closes exactly at the expiry.
    await expect(port(1_000).deposited(intent as never, intent.expiresAt)).rejects.toMatchObject({ code: "RPC_LAGGING" });
    await expect(port(1_001).deposited(intent as never, intent.expiresAt)).resolves.toBe(false);
  });
});

describe("deployers", () => {
  const signer = Keypair.random();
  const envelope = {
    publicKey: signer.publicKey(),
    async signEnvelope(txXdr: string, network: string) {
      const tx = TransactionBuilder.fromXdr(txXdr, network);
      return signer.sign(tx.hash());
    },
  };
  const quota = { maxStroops: 10_000_000_000n, maxOperations: 1000 };
  const quotas = { perSession: quota, perAccount: quota, global: quota };
  const passkey = () => ({ credentialId: randomBytes(32).toString("base64url"), publicKey: Buffer.concat([Buffer.from([4]), randomBytes(64)]) });

  const account = (over: Partial<RpcPort> = {}) => createDeploymentSponsor({
    client: clientWith(over), store: createExecutionStore(db.pool), signer: envelope, poll: { attempts: 2, intervalMs: 1 },
    policy: { accountWasmHash: "33".repeat(32), webauthnVerifier: fixtureContract("verifier"), maxFeeStroops: 10_000_000_000n, ...quotas },
  });
  const request = () => ({ sessionId: "s", accountId: randomUUID(), requestKey: "k", wasmHash: "33".repeat(32), passkey: passkey() });

  /** A send whose outcome can no longer be learned, past its time bound. */
  async function expiredUnknown() {
    const tx = new TransactionBuilder(new Account(signer.publicKey(), "1"), { fee: BASE_FEE, networkPassphrase: PASSPHRASE, timebounds: { minTime: 0, maxTime: 10 } }).build();
    const id = randomUUID();
    await db.pool.query(
      `INSERT INTO executions (id, action_key, kind, state, expected, tx_hash, signed_xdr, valid_until)
       VALUES ($1, $2, 'ACCOUNT_DEPLOY', 'UNKNOWN', $3, $4, $5, to_timestamp(10))`,
      [id, `old:${id}`, JSON.stringify({ source: signer.publicKey() }), Buffer.from(tx.hash()).toString("hex"), tx.toXdr()]);
  }

  it("are not blocked for ever by an expired transaction nobody can settle", async () => {
    await expiredUnknown();
    await expect(account().deploy(request())).resolves.toMatchObject({ record: expect.anything() });
    const deployer = createContractDeployer({ client: clientWith({}), store: createExecutionStore(db.pool), signer: envelope,
      allowedWasm: ["44".repeat(32)], maxFeeStroops: 10_000_000_000n, quotas, poll: { attempts: 2, intervalMs: 1 } });
    const contract = { sessionId: "s", accountId: "a", groupId: null as never, wasmHash: "44".repeat(32), salt: randomBytes(32), constructorArgs: [] };
    // Whatever the fixture makes of the new contract, the old row does not refuse it.
    await expect(deployer.deploy(contract, 1).catch((e: { code?: string }) => e.code)).resolves.not.toBe("SEQUENCE_LANE_BUSY");
    await db.pool.query("DELETE FROM executions");
  });

  it("keep only host error names from a failed simulation", async () => {
    const secret = `https://rpc.example/${randomBytes(8).toString("hex")}`;
    const failing = { simulateTransaction: (async () => ({ _parsed: true, id: "F", latestLedger: 1, events: [], error: `HostError: Error(Auth, InvalidAction) ${secret}` })) as unknown as RpcPort["simulateTransaction"] };
    await expect(account(failing).deploy(request())).rejects.toMatchObject({ code: "SIMULATION_FAILED" });
    const deployer = createContractDeployer({ client: clientWith({ ...failing, getLedgerEntries: fixture.getLedgerEntries }), store: createExecutionStore(db.pool),
      signer: envelope, allowedWasm: ["44".repeat(32)], maxFeeStroops: 10_000_000_000n, quotas });
    await deployer.deploy({ sessionId: "s", accountId: "a", groupId: null as never, wasmHash: "44".repeat(32), salt: randomBytes(32), constructorArgs: [] }, 1).catch(() => {});
    const { rows } = await db.pool.query<{ effect: { error: string } }>("SELECT effect FROM executions WHERE state = 'REJECTED'");
    expect(rows.map((r) => r.effect.error)).toEqual(["Error(Auth, InvalidAction)", "Error(Auth, InvalidAction)"]);
  });
});

describe("the transfer watcher after a retention gap", () => {
  it("resumes a margin past the oldest retained ledger", async () => {
    await db.pool.query("INSERT INTO cursors (name, cursor, ledger, gap_detected) VALUES ('transfers:CASSET', '', 5, false)");
    const client = clientWith({ getHealth: (async () => ({ status: "healthy", oldestLedger: 500, latestLedger: 900 })) as unknown as RpcPort["getHealth"] });
    await watchTransfers(db.pool, client, { observeTransfers: async () => {} }, "CASSET");
    expect((await db.pool.query("SELECT ledger FROM cursors WHERE name = 'transfers:CASSET'")).rows[0].ledger).toBe("600");
  });
});
