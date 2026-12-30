/**
 * One member, one address: what is shown before an account exists is what is created, whatever the member does first.
 * The real server and database, EMULATOR passkeys and a LOCAL_UNIT chain fixture with the factory and router on it.
 */
import { randomUUID } from "node:crypto";
import { Address, Keypair, nativeToScVal, scValToNative, SorobanDataBuilder, Transaction, xdr } from "../../../packages/identity/test/sdk.ts";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { composePorts, DEFAULT_LIMITS } from "../../../apps/api/src/compose.ts";
import { buildServer } from "../../../apps/api/src/server.ts";
import { createChainClient, keypairEnvelopeSigner, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { keyData, listCredentials, TESTNET_SMART_ACCOUNT } from "../../../packages/identity/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { predictedAccountAddress } from "../../../packages/payments/src/index.ts";
import { prices } from "../../../packages/payments/test/fixtures.ts";
import { requireAsset, USDC, XLM } from "../../../packages/registry/src/index.ts";
import { fixtureContract, LocalChain } from "./local-chain.ts";
import { httpClient, ORIGIN, signUp, sponsorSigner, type Member } from "./support.ts";

const ROUTER = fixtureContract("router");
const FACTORY = fixtureContract("factory");
const ROUTER_WASM = "aa".repeat(32);
const FACTORY_WASM = "bb".repeat(32);
const OTHER = "ee".repeat(32);
const FEE_TO = Keypair.random().publicKey();
const address = (a: string) => nativeToScVal(Address.fromString(a));
const map = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k]! })));

class FactoryChain extends LocalChain {
  /** What the factory answers instead of its own rule. */
  wrongAddress: string | null = null;
  /** The code of the accounts the factory makes. */
  accountCode: string = TESTNET_SMART_ACCOUNT.accountWasmHash;
  factoryCode = FACTORY_WASM;
  /** Throws from the first ledger read after the next send, as a process that stops between the send and the record. */
  dropAfter: number | null = null;

  constructor() {
    super();
    this.contracts.set(ROUTER, { wasmHash: ROUTER_WASM, rules: [], nextId: 0 });
    this.reset();
  }
  reset() {
    this.wrongAddress = null; this.accountCode = TESTNET_SMART_ACCOUNT.accountWasmHash; this.factoryCode = FACTORY_WASM;
    this.dropAfter = null; this.send = "ACCEPT";
    this.contracts.set(FACTORY, { wasmHash: FACTORY_WASM, rules: [], nextId: 0 });
  }

  make(data: Buffer): string {
    const account = predictedAccountAddress(FACTORY, data.toString("hex"));
    if (!this.contracts.has(account)) {
      this.contracts.set(account, { wasmHash: this.accountCode, nextId: 1, rules: [{ id: 0, name: "owner", verifier: TESTNET_SMART_ACCOUNT.webauthnVerifier, keyData: data }] });
    }
    return account;
  }

  override client() {
    const inner = this.port() as unknown as Record<string, (...a: never[]) => Promise<Record<string, unknown>>>;
    const called = (tx: Transaction) => {
      const func = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func;
      if (func.type !== "hostFunctionTypeInvokeContract") return null;
      const call = func.invokeContract;
      return { contract: Address.fromScAddress(call.contractAddress).toString(), fn: call.functionName.toString(), args: call.args };
    };
    const answer = (retval: xdr.ScVal) => ({
      _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], minResourceFee: "5000", transactionData: {}, result: { auth: [], retval },
    });
    const port = {
      ...inner,
      getLedgerEntries: async (...keys: never[]) => {
        if (this.dropAfter !== null && this.sent.length > this.dropAfter) { this.dropAfter = null; throw new Error("FIXTURE provider dropped"); }
        return inner.getLedgerEntries!(...keys);
      },
      simulateTransaction: async (tx: Transaction, resources: never, mode?: string) => {
        const call = called(tx);
        if (call?.contract === ROUTER && call.fn === "config") {
          const caps = [[requireAsset(XLM.id).contract, 50_000_000n], [requireAsset(USDC.id).contract, 10_000_000n]] as const;
          return answer(map({
            fee_to: address(FEE_TO), factory: address(FACTORY),
            fee_caps: xdr.ScVal.scvMap([...caps].sort().map(([t, cap]) => new xdr.ScMapEntry({ key: address(t), val: nativeToScVal(cap, { type: "i128" }) }))),
          }));
        }
        if (call?.contract === FACTORY) {
          if (call.fn === "config") {
            return answer(map({ account_code: xdr.ScVal.scvBytes(Buffer.from(TESTNET_SMART_ACCOUNT.accountWasmHash, "hex")), verifier: address(TESTNET_SMART_ACCOUNT.webauthnVerifier) }));
          }
          const data = Buffer.from(scValToNative(call.args[0]!) as Uint8Array);
          // Simulating never creates anything.
          const made = this.wrongAddress ?? predictedAccountAddress(FACTORY, data.toString("hex"));
          return { ...answer(address(made)), transactionData: new SorobanDataBuilder().setResourceFee(5000n) };
        }
        return inner.simulateTransaction!(tx as never, resources, mode as never);
      },
      sendTransaction: async (tx: Transaction) => {
        const call = called(tx);
        const hash = Buffer.from(tx.hash()).toString("hex");
        try {
          return await inner.sendTransaction!(tx as never);
        } finally {
          if (call?.contract === FACTORY && call.fn === "create" && this.included.has(hash)) {
            this.make(Buffer.from(scValToNative(call.args[0]!) as Uint8Array));
          }
        }
      },
    } as unknown as RpcPort;
    return createChainClient({ rpcUrl: "https://fixture.invalid", server: port });
  }
}

const chain = new FactoryChain();
let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let app: Awaited<ReturnType<typeof buildServer>>;
let http: ReturnType<typeof httpClient>;
let n = 0;

// Making and dropping the database can take longer than the default ten seconds on a busy machine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

beforeAll(async () => {
  db = await temporaryDatabase();
  const client = chain.client();
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  const { ports } = composePorts({
    pool: db.pool, client, publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, poll: { attempts: 2, intervalMs: 1 },
    limits: { ...DEFAULT_LIMITS, reserveFloorStroops: 0n },
    payments: {
      deployment: { router: ROUTER, routerWasmHash: ROUTER_WASM, accountFactory: FACTORY, factoryWasmHash: FACTORY_WASM, feeRecipient: FEE_TO },
      relayer: keypairEnvelopeSigner(Keypair.random()), reservedSources: [],
      flags: { engine: true, relayed: true, activation: true, deposits: true, requests: true },
      prices: { observe: async () => prices(Math.floor(Date.now() / 1000)) },
    },
  });
  app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, logger: process.env.LOG ? { level: "error" } : false,
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous }, ports,
  });
  http = httpClient(await app.listen({ host: "127.0.0.1", port: 0 }));
});
afterAll(async () => {
  await app.close();
  await db.drop();
});
beforeEach(() => chain.reset());

const join = () => signUp(http, `m${++n}`);
const receive = async (m: Member) => (await http(m.cookie, "GET", "/v1/me/receive")).body as { status: string; address: string | null; reason: string | null; earlierAddress?: string };
const create = (m: Member) => http(m.cookie, "POST", "/v1/account/deployment", {});
const account = async (m: Member) => (await db.pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1", [m.userId])).rows[0]!.smart_account;
/** Where the factory puts the account of this member's first passkey. */
const expected = async (m: Member) => predictedAccountAddress(FACTORY, keyData((await listCredentials(db.pool, m.userId))[0]!).toString("hex"));

describe("one member, one address", () => {
  it("creates the account at the address that was shown", async () => {
    const m = await join();
    const shown = await receive(m);
    expect(shown).toMatchObject({ status: "NOT_DEPLOYED", address: await expected(m) });
    const made = await create(m);
    expect([made.status, made.body.smartAccount]).toEqual([200, shown.address]);
    expect(await account(m)).toBe(shown.address);
    expect(await receive(m)).toMatchObject({ status: "READY", address: shown.address });
    expect((await receive(m)).earlierAddress).toBeUndefined();
  });

  it("shows the created address when the account is created first", async () => {
    const m = await join();
    const made = await create(m);
    expect(made.body.smartAccount).toBe(await expected(m));
    expect(await receive(m)).toMatchObject({ status: "READY", address: made.body.smartAccount });
  });

  it("agrees when both are asked at once", async () => {
    const m = await join();
    const [shown, made] = await Promise.all([receive(m), create(m)]);
    expect(made.status).toBe(200);
    expect([shown.address, made.body.smartAccount]).toEqual([await expected(m), await expected(m)]);
  });

  it("finishes a creation that stopped between the signature and the send", async () => {
    const m = await join();
    const shown = await receive(m);
    const held = async () => (await db.pool.query("SELECT 1 FROM executions WHERE state = 'SIGNED_PERSISTED' AND action_key LIKE $1", [`deploy:${m.userId}:%`])).rowCount;
    // The state the process is left in: signed and stored, never sent.
    chain.send = "DROP";
    await db.pool.query("CREATE FUNCTION stop_before_send() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FIXTURE stopped'; END; $$");
    await db.pool.query("CREATE TRIGGER stop_before_send BEFORE UPDATE ON executions FOR EACH ROW WHEN (NEW.state IN ('SUBMITTED','FAILED')) EXECUTE FUNCTION stop_before_send()");
    const sent = chain.sent.length;
    try {
      expect((await create(m)).status).toBeGreaterThanOrEqual(500);
      expect([chain.sent.length, await held()]).toEqual([sent, 1]);
    } finally {
      await db.pool.query("DROP TRIGGER stop_before_send ON executions; DROP FUNCTION stop_before_send()");
    }
    chain.send = "ACCEPT";
    const made = await create(m);
    expect([made.status, made.body.smartAccount]).toEqual([200, shown.address]);
    expect(chain.sent.length).toBe(sent + 1);
  });

  it.each(["LOSE_RESPONSE", "after the send"] as const)("finds a creation whose answer was lost (%s) and does not send again", async (how) => {
    const m = await join();
    const shown = await receive(m);
    if (how === "LOSE_RESPONSE") chain.send = "LOSE_RESPONSE";
    else chain.dropAfter = chain.sent.length;
    const sent = chain.sent.length;
    await create(m);
    chain.send = "ACCEPT";
    const view = await http(m.cookie, "GET", "/v1/account");
    expect(view.body.smartAccount).toBe(shown.address);
    expect((await create(m)).body.smartAccount).toBe(shown.address);
    expect(chain.sent.length).toBe(sent + 1);
  });

  it("makes no other address when the first owner passkey has been replaced", async () => {
    const m = await join();
    const shown = await receive(m);
    const [first] = await listCredentials(db.pool, m.userId);
    await db.pool.query(
      `INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role) SELECT $2, user_id, public_key, authenticator_kind, role FROM credentials WHERE credential_id = $1`,
      [first!.credentialId, Buffer.from(randomUUID()).toString("base64url")]);
    await db.pool.query("UPDATE credentials SET revoked_at = now() WHERE credential_id = $1", [first!.credentialId]);
    const sent = chain.sent.length;
    const made = await create(m);
    expect([made.status, made.body.error?.code]).toEqual([400, "ACCOUNT_NOT_VERIFIED"]);
    expect([chain.sent.length, await account(m)]).toEqual([sent, null]);
    expect(shown.address).not.toBeNull();
  });

  it("succeeds when somebody else had the factory create the account first", async () => {
    const m = await join();
    const shown = await receive(m);
    chain.make(keyData((await listCredentials(db.pool, m.userId))[0]!));
    const made = await create(m);
    expect([made.status, made.body.smartAccount]).toEqual([200, shown.address]);
  });

  it.each([
    ["answers another address", () => { chain.wrongAddress = fixtureContract("elsewhere"); }],
    ["runs other code", () => { chain.contracts.set(FACTORY, { wasmHash: OTHER, rules: [], nextId: 0 }); }],
  ])("sends nothing when the factory %s", async (_name, break_) => {
    const m = await join();
    break_();
    const sent = chain.sent.length;
    expect((await create(m)).status).not.toBe(200);
    expect([chain.sent.length, await account(m)]).toEqual([sent, null]);
  });

  it("records nothing when the account made runs other code, or is not this member's alone", async () => {
    const m = await join();
    chain.accountCode = OTHER;
    expect((await create(m)).status).not.toBe(200);
    expect(await account(m)).toBeNull();

    const other = await join();
    const made = chain.make(keyData((await listCredentials(db.pool, other.userId))[0]!));
    chain.contracts.get(made)!.rules.push({ id: 1, name: "owner", verifier: TESTNET_SMART_ACCOUNT.webauthnVerifier, keyData: Buffer.concat([Buffer.from([4]), Buffer.alloc(80, 7)]) });
    chain.contracts.get(made)!.nextId = 2;
    expect((await create(other)).status).not.toBe(200);
    expect(await account(other)).toBeNull();
  });

  it("refuses in the database any other address than the one shown", async () => {
    const m = await join();
    await receive(m);
    await expect(db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [m.userId, fixtureContract("another")]))
      .rejects.toMatchObject({ constraint: "users_one_address" });
  });

  it("does not create a second account for a member who has one", async () => {
    const m = await join();
    const shown = await receive(m);
    // As a first payment leaves it: the account exists and is recorded, with no sponsored creation.
    chain.make(keyData((await listCredentials(db.pool, m.userId))[0]!));
    expect(await receive(m)).toMatchObject({ status: "READY", address: shown.address });
    const sent = chain.sent.length;
    const again = await create(m);
    expect([again.status, again.body.error?.field]).toEqual([400, "ACCOUNT_EXISTS"]);
    expect(chain.sent.length).toBe(sent);
  });

  it("tells a member who was given another address than the one shown", async () => {
    const m = await join();
    const shown = await receive(m);
    const other = fixtureContract(`earlier-${m.userId}`);
    chain.contracts.set(other, { wasmHash: TESTNET_SMART_ACCOUNT.accountWasmHash, nextId: 1,
      rules: [{ id: 0, name: "owner", verifier: TESTNET_SMART_ACCOUNT.webauthnVerifier, keyData: keyData((await listCredentials(db.pool, m.userId))[0]!) }] });
    // As a server from before the database refused it left the member.
    await db.pool.query("ALTER TABLE users DISABLE TRIGGER users_one_address");
    await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [m.userId, other]);
    await db.pool.query("ALTER TABLE users ENABLE TRIGGER users_one_address");
    expect(await receive(m)).toMatchObject({ status: "READY", address: other, earlierAddress: shown.address });
  });
});
