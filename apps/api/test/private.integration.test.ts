/**
 * Private payments on the server, against a stand-in node and pool: no network, no contract and no prover. It proves what
 * the server refuses, what it sends and how often, and that nothing it keeps ties a person to a private transaction.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Address, authorizeEntry, Asset, nativeToScVal, Keypair, Networks, rpc, scValToNative, SorobanDataBuilder, StrKey, Operation, xdr, type Transaction } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { keypairEnvelopeSigner, type ChainClient } from "@sync-stellar/chain-stellar";
import {
  buildPayIn, buildPayment, buildSpend, emptyState, extOf, KIND, newRecoveryCode, ownReceivingKey, sealNote, sync as walletSync, WalletSecrets, type Spend, type Wallet, type WalletState,
} from "@sync-stellar/private-wallet";
import { loadArtifacts } from "@sync-stellar/private-wallet/node";
import { XLM } from "@sync-stellar/registry";
import { PINNED_POOL_CODE } from "@sync-stellar/asset-groups";
import { LENDING_POOL } from "@sync-stellar/private-route";
import { personCounts, PERSON_LIMITS } from "../src/private/limits.ts";
import { oneTimeCalls } from "../src/private/one-time.ts";
import { offPrivate, type OneTimeAddresses, type SwapTrader } from "../src/private/port.ts";
import { privateRoutes } from "@sync-stellar/schemas";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { checkPool, TEST_DOLLAR, type PoolFacts, type PoolReader } from "../src/private/chain.ts";
import { privateFromEnv, startPrivate, startRelayer } from "../src/private/config.ts";
import { BUDGET, createSender, type Budget } from "../src/private/sender.ts";
import { receivingKeyMessage } from "../src/private/keys.ts";
import { createPrivate, type PrivateDeps } from "../src/private/service.ts";
import { address, verifyingKeyVal } from "../src/private/xdr.ts";
import { call, createActor, createDatabase, ORIGIN, sha256, testServer, type Actor } from "./support.ts";

const PASSPHRASE = Networks.TESTNET;
const POOL = StrKey.encodeContract(randomBytes(32));
const relayer = Keypair.random();
/** Under the field size. */
const word = (seed: string | number = randomUUID()): string => `00${createHash("sha256").update(String(seed)).digest("hex").slice(2)}`;
const sealedBytes = (seed: string = randomUUID()): string => Array.from({ length: 6 }, (_, i) => createHash("sha256").update(`${seed}${i}`).digest("hex")).join("").slice(0, 352);
const leafOf = (asset: number, amount: bigint, oc: string) => word(`leaf${asset}:${amount}:${oc}`);

/** The node and the pool it answers for. */
class Chain {
  now = Math.floor(Date.now() / 1000);
  sequence = 100n;
  send: "APPLY" | "LOSE" | "DROP" = "APPLY";
  readonly sent: { fn: string; hash: string }[] = [];
  readonly spent = new Set<string>();
  readonly accounts = new Set<string>([relayer.publicKey()]);
  readonly notes = [{ position: 0, leaf: word("leaf0"), sealed: sealedBytes("note0") }];
  private readonly results = new Set<string>();
  /** A node that asks for somebody's authorization, or that cannot read an account. */
  asksAuth = false;
  down = false;
  /** A pool that answers its views and its own storage, and checks what it is sent. Set by the real-prover test. */
  real: { view(fn: string, args: unknown[]): xdr.ScVal | null; instance: xdr.LedgerEntryData; apply(fn: string, args: xdr.ScVal[]): Promise<void> } | null = null;

  readonly balances = new Map<string, bigint>();
  /** What the lending pool's address runs. */
  poolCode: string = PINNED_POOL_CODE;

  private instance(): xdr.LedgerEntryData {
    return xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(), contract: Address.fromString(LENDING_POOL.pool).toScAddress(), key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(this.poolCode, "hex")), storage: null })),
    }));
  }

  /** What a node records for the calls of a one-time address: the call itself, with the token's transfer under it. */
  private wanted(tx: Transaction): xdr.SorobanAuthorizationEntry[] | null {
    const op = tx.operations[0]!;
    if (op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") return null;
    const { contractAddress, functionName, args } = op.func.invokeContract;
    const fn = functionName.toString();
    if (fn !== "pay_in" && fn !== "submit") return null;
    const contract = Address.fromScAddress(contractAddress).toString();
    const from = Address.fromScVal(args[0]!).toString();
    const request = fn === "submit" ? (scValToNative(args[3]!) as { address: string; amount: bigint; request_type: number }[])[0]! : null;
    const paid = request ? (request.request_type === 0 ? { token: request.address, amount: request.amount } : null)
      : { token: facts.tokens[(scValToNative(args[1]!) as number) - 1]!, amount: scValToNative(args[2]!) as bigint };
    const invocation = (to: string, name: string, values: xdr.ScVal[], sub: xdr.SorobanAuthorizedInvocation[]) => new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(to).toScAddress(), functionName: name, args: values,
      })), subInvocations: sub,
    });
    const transfer = paid ? [invocation(paid.token, "transfer", [args[0]!, Address.fromString(contract).toScVal(), nativeToScVal(paid.amount, { type: "i128" })], [])] : [];
    return [new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
        address: Address.fromString(from).toScAddress(), nonce: BigInt(`0x${randomBytes(6).toString("hex")}`), signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
      })),
      rootInvocation: invocation(contract, fn, [...args], transfer),
    })];
  }

  private account(id: string): xdr.LedgerEntryData {
    return xdr.LedgerEntryData.account(new xdr.AccountEntry({
      accountId: Keypair.fromPublicKey(id).xdrPublicKey(), balance: this.balances.get(id) ?? 10n ** 11n, seqNum: this.sequence, numSubEntries: 0, inflationDest: null, flags: 0,
      homeDomain: "", thresholds: new Uint8Array([1, 0, 0, 0]), signers: [], ext: xdr.AccountEntryExt.v0(),
    }));
  }

  private call(tx: Transaction): { fn: string; spends: string[] } {
    const op = tx.operations[0]!;
    if (op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") return { fn: op.type, spends: [] };
    const { functionName, args } = op.func.invokeContract;
    const fn = functionName.toString();
    if (fn === "pay_in" || fn === "submit") return { fn, spends: [] };
    if (fn === "open_exit") {
      const hex = (i: number) => Buffer.from(scValToNative(args[i]!) as Uint8Array).toString("hex");
      return { fn, spends: [word(`nf${hex(5)}${hex(2)}${scValToNative(args[3]!) as number}`)] };
    }
    const spends = args.flatMap((arg) => (scValToNative(arg) as { inputs: Uint8Array[] }).inputs.slice(1, 3).map((v) => Buffer.from(v).toString("hex")));
    return { fn, spends };
  }

  client(): ChainClient {
    const node = {
      getLatestLedger: async () => ({ sequence: 500, closeTime: String(this.now) }),
      getLedgerEntries: async (key: xdr.LedgerKey) => {
        if (this.real && key.type === "contractData") return { entries: [{ key, val: this.real.instance }], latestLedger: 500 };
        if (this.down) throw new Error("node down");
        if (key.type === "contractData" && Address.fromScAddress(key.contractData.contract).toString() === LENDING_POOL.pool) return { entries: [{ key, val: this.instance() }], latestLedger: 500 };
        const found = [...this.accounts].find((id) => xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(id).xdrPublicKey() })).toXdr("base64") === key.toXdr("base64"));
        return { entries: found ? [{ key, val: this.account(found) }] : [], latestLedger: 500 };
      },
      simulateTransaction: async (tx: Transaction, _extra?: unknown, mode?: string) => {
        const answer = (retval: xdr.ScVal) => ({
          _parsed: true, latestLedger: 500, minResourceFee: "100000", transactionData: new SorobanDataBuilder(), result: { auth: this.asksAuth ? [{}] : [], retval }, events: [],
        });
        const op = tx.operations[0]!;
        if (this.real && op.type === "invokeHostFunction" && op.func.type === "hostFunctionTypeInvokeContract") {
          const viewed = this.real.view(op.func.invokeContract.functionName.toString(), op.func.invokeContract.args.map((a) => scValToNative(a)));
          if (viewed) return answer(viewed);
        }
        const wanted = this.wanted(tx);
        if (wanted) return { ...answer(xdr.ScVal.scvVoid()), result: { auth: mode === "record" ? wanted : [], retval: xdr.ScVal.scvVoid() } };
        return this.call(tx).spends.some((nf) => this.spent.has(nf))
          ? { _parsed: true, latestLedger: 500, error: "AlreadySpent", events: [] } : answer(xdr.ScVal.scvVoid());
      },
      sendTransaction: async (tx: Transaction) => {
        const { fn, spends } = this.call(tx);
        const hash = Buffer.from(tx.hash()).toString("hex");
        this.sent.push({ fn, hash });
        const op = tx.operations[0]!;
        if (this.real && op.type === "invokeHostFunction" && op.func.type === "hostFunctionTypeInvokeContract") await this.real.apply(fn, op.func.invokeContract.args);
        if (this.send !== "DROP") {
          spends.forEach((nf) => this.spent.add(nf));
          this.sequence = BigInt(tx.sequence);
          this.results.add(hash);
        }
        if (this.send !== "APPLY") throw new Error("no answer");
        return { status: "PENDING", hash };
      },
      getTransaction: async (hash: string) => ({
        status: this.results.has(hash) ? rpc.Api.GetTransactionStatus.SUCCESS : rpc.Api.GetTransactionStatus.NOT_FOUND,
        latestLedgerCloseTime: this.now, oldestLedgerCloseTime: 0,
      }),
    };
    return { network: { passphrase: PASSPHRASE }, rpc: async () => node } as unknown as ChainClient;
  }

  reader(): PoolReader {
    return {
      head: async () => ({ count: this.notes.length, root: word(`root${this.notes.length}`), time: this.now }),
      note: async (position) => this.notes[position]!,
      isSpent: async (nf) => this.spent.has(nf),
      identity: async () => ({ wasmHash: null, verifier: null, config: null }),
    };
  }
}

const facts: PoolFacts = {
  pool: POOL, wasmHash: word("wasm"), verifyingKeyHash: word("vk"), maxPayIn: [1_000_000n, 1_000_000n], maxTotal: [10n ** 9n, 10n ** 9n],
  tokens: [XLM.contract, TEST_DOLLAR],
};

const traderOwner = word("trader");
let halves = 0, dropped = 0, changeFirst = false;
const trader: SwapTrader = {
  owner: traderOwner, viewPublic: "22".repeat(32),
  oc: async (owner, rho) => word(`oc${owner}${rho}`),
  leaf: async (asset, amount, oc) => leafOf(asset, amount, oc),
  readable: (sealed) => sealed.startsWith("aa"),
  verify: async (spend) => !spend.proof.a.startsWith("ee"),
  free: async () => [{ position: 0, amount: 1_000_000n }],
  async half({ asset, pay, requireLeaf, deadline }) {
    halves++;
    return {
      spend: {
        proof: { a: "ab".repeat(96), b: "ab".repeat(192), c: "ab".repeat(96) },
        inputs: [word("root"), word(), word(), ...(changeFirst ? [word(), leafOf(asset, pay.amount, pay.oc)] : [leafOf(asset, pay.amount, pay.oc), word()]), "0".repeat(64), "0".repeat(64)],
        side: { recipient: null, relayer: null, fee: "0", deadline, sealed: [pay.sealed, sealedBytes()], requireLeaf },
      },
      dropped: () => { dropped++; },
    };
  },
};

const dollar = () => new Asset("USDC", "GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56");
let extraOperation = false;
const addresses: OneTimeAddresses = {
  operations: ({ publicKey, relayer: source, dollar: line }) => [
    Operation.beginSponsoringFutureReserves({ source, sponsoredId: publicKey }),
    Operation.createAccount({ source, destination: publicKey, startingBalance: "0" }),
    ...(line ? [Operation.changeTrust({ source: publicKey, asset: dollar() })] : []),
    ...(extraOperation ? [Operation.payment({ destination: publicKey, asset: Asset.native(), amount: "5" })] : []),
    Operation.endSponsoringFutureReserves({ source: publicKey }),
  ],
};

let db: Awaited<ReturnType<typeof createDatabase>>;
let pool: pg.Pool;
let chain: Chain;
let app: FastifyInstance;
let alice: Actor, bob: Actor, mallory: Actor;
const logs: string[] = [];
const authenticator = new SoftwareAuthenticator(ORIGIN);
const smartAccount = StrKey.encodeContract(randomBytes(32));
const prepared: { args: readonly xdr.ScVal[]; contract: string; fn: string }[] = [];

async function server({ budget = BUDGET, ...over }: Partial<PrivateDeps> & { budget?: Budget } = {}): Promise<FastifyInstance> {
  const service = createPrivate({
    pool, client: chain.client(), reader: chain.reader(), facts,
    sender: createSender({ pool, client: chain.client(), reader: chain.reader(), signer: keypairEnvelopeSigner(relayer), budget, poll: { attempts: 2, intervalMs: 1 } }),
    relyingParty: { rpId: "localhost", rpName: "Sync", origins: [ORIGIN] },
    accounts: { verified: async () => smartAccount, holds: async () => true },
    payIn: {
      origin: ORIGIN, sponsorFor: () => ({ sponsor: async () => { throw new Error("not used"); } }),
      approvals: {
        choose: async () => ({ credentialId: "c" }) as never,
        prepare: async (request) => { prepared.push(request); throw new (await import("@sync-stellar/domain")).Refusal("SPONSOR_LOW"); },
        complete: async () => { throw new Error("not used"); },
      },
    },
    trader, hashes: { nullifier: async (nk, rho, position) => word(`nf${nk}${rho}${position}`) }, addresses,
    notesMaxAgeMs: 0, ...over,
  });
  return testServer(pool, { ports: { private: service.port }, logger: { level: "trace", stream: { write: (line) => { logs.push(line); } } } });
}

beforeAll(async () => {
  db = await createDatabase();
  pool = db.pool;
  chain = new Chain();
  app = await server();
  alice = await createActor(pool, "Alice", smartAccount);
  bob = await createActor(pool, "Bob");
  mallory = await createActor(pool, "Mallory");
});
afterAll(async () => { await app.close(); await db.drop(); });
beforeEach(() => { chain.send = "APPLY"; chain.asksAuth = false; chain.down = false; extraOperation = false; changeFirst = false; });

const spend = (over: { inputs?: Partial<Record<number, string>>; side?: Record<string, unknown>; proof?: string } = {}) => {
  const zero = "0".repeat(64);
  const inputs = [word("root"), word(), word(), word(), word(), zero, zero].map((v, i) => over.inputs?.[i] ?? v);
  return {
    proof: { a: over.proof ?? "ab".repeat(96), b: "ab".repeat(192), c: "ab".repeat(96) }, inputs,
    side: { recipient: null, relayer: null, fee: "0", deadline: chain.now + 90, sealed: [sealedBytes(), sealedBytes()], requireLeaf: null, ...over.side },
  };
};
const transact = (body = spend()) => ({ kind: "TRANSACT", pool: POOL, spend: body });
const exit = () => ({
  kind: "OPEN_EXIT", pool: POOL,
  exit: {
    asset: 1, amount: "777123", rho: word(), position: 3, path: Array.from({ length: 20 }, () => word()), nk: word(), pkHash: word(),
    exitPk: "33".repeat(32), to: Keypair.random().publicKey(), signature: "ab".repeat(64),
  },
});
const relay = (actor: Actor, body: unknown) => call(app, actor, "POST", "/v1/private/relay", body);

describe("switched off", () => {
  it("answers every route as not found", async () => {
    const off = await testServer(pool);
    const [address_, note] = [Keypair.random().publicKey(), sealedBytes()];
    const id = randomUUID();
    const bodies: Record<keyof typeof privateRoutes, unknown> = {
      privateConfig: null, privateNotes: null, myPrivateReceivingKey: null, contactPrivateReceivingKey: null,
      putPrivateReceivingKey: { owner: word(), viewPublic: word(), proof: { kind: "WALLET", address: address_, signature: "a" } },
      privatePayIn: { asset: 1, amountAtoms: "1", oc: word(), sealed: note },
      submitPrivatePayIn: { operationId: id, credentialId: "a", clientDataJSON: "a", authenticatorData: "a", signature: "a" },
      privateRelay: transact(),
      privateSwapQuote: { giveAsset: 1, giveAtoms: "100", getAsset: 2, oc: word(), sealed: note },
      privateSwap: { quoteId: id, pool: POOL, spend: spend() },
      privateAddressPrepare: { publicKey: address_, dollar: false },
      privateAddress: { publicKey: address_, dollar: false, sequence: "1", maxTime: 1, signature: "ab".repeat(64) },
      privateNotice: { personId: id },
      privateAddressCallPrepare: { publicKey: address_, call: { kind: "LEND", asset: 1, amountAtoms: "1" } },
      privateAddressCall: { publicKey: address_, call: { kind: "LEND", asset: 1, amountAtoms: "1" }, entry: "AAAA" },
      privateAddressClosePrepare: { publicKey: address_, dollar: false },
      privateAddressClose: { publicKey: address_, dollar: false, sequence: "1", maxTime: 1, signature: "ab".repeat(64) },
    };
    for (const [name, route] of Object.entries(privateRoutes)) {
      const response = await call(off, alice, route.method, route.path.replace(":userId", id), bodies[name as keyof typeof privateRoutes] ?? undefined);
      expect([name, response.statusCode]).toEqual([name, 404]);
    }
    await off.close();
  });
});

describe("the settings", () => {
  const set = () => ({
    PRIVATE_PREVIEW: "1", PRIVATE_POOL_ID: POOL, PRIVATE_POOL_WASM_HASH: word("wasm"), PRIVATE_POOL_VK_HASH: word("vk"),
    PRIVATE_ARTIFACTS_DIR: "artifacts", PRIVATE_RELAYER_SECRET_KEY: Keypair.random().secret(), PRIVATE_TRADER_CODE: "twelve words",
  }) as Record<string, string | undefined>;

  it("are off unless asked for, and take the secrets out of the environment either way", () => {
    const env = Object.assign(set(), { PRIVATE_PREVIEW: "0" });
    // The relayer alone, for the way out of private members of a group.
    expect(privateFromEnv(env, [])).toMatchObject({ pool: POOL, service: null });
    expect(privateFromEnv({}, [])).toBeNull();
    expect([env.PRIVATE_RELAYER_SECRET_KEY, env.PRIVATE_TRADER_CODE]).toEqual([undefined, undefined]);
  });

  it("need a relayer that is no other account, and never repeat a bad secret", () => {
    const env = set();
    const own = Keypair.fromSecret(env.PRIVATE_RELAYER_SECRET_KEY!).publicKey();
    expect(() => privateFromEnv(env, [own])).toThrow("ENV_INVALID");
    expect(privateFromEnv(set(), [own])?.service?.traderCode).toBe("twelve words");
    const wrong = { ...set(), PRIVATE_RELAYER_SECRET_KEY: "SNOTAKEY" };
    expect(() => privateFromEnv(wrong, [])).toThrow(expect.objectContaining({ detail: { invalid: "PRIVATE_RELAYER_SECRET_KEY" } }) as Error);
    expect(() => privateFromEnv({ ...set(), PRIVATE_POOL_ID: "G" }, [])).toThrow("ENV_INVALID");
  });
});

describe("the pool that is switched on", () => {
  const key = { alpha_neg: "11".repeat(96), beta: "22".repeat(192), gamma_neg: "33".repeat(192), delta_neg: "44".repeat(192), ic: Array<string>(9).fill("55".repeat(96)) };
  const file = Buffer.from(JSON.stringify(key));
  const expected = { pool: POOL, wasmHash: word("wasm"), verifyingKeyHash: createHash("sha256").update(file).digest("hex"), verifyingKey: file };
  const i128 = (value: bigint) => xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: value }));
  const config = (tokens: string[]) => xdr.ScVal.scvMap([
    ["max_pay_in", xdr.ScVal.scvVec([i128(5n), i128(6n)])], ["max_total", xdr.ScVal.scvVec([i128(7n), i128(8n)])],
    ["tokens", xdr.ScVal.scvVec(tokens.map(address))],
  ].map(([name, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name as string), val: val as xdr.ScVal })));
  const reading = (over: object = {}): PoolReader => ({
    ...chain.reader(),
    identity: async () => ({ wasmHash: expected.wasmHash, verifier: verifyingKeyVal(file), config: config([XLM.contract, TEST_DOLLAR]), ...over }),
  });

  it("keeps the whole feature off when the ledger's pool is not the one named", async () => {
    const directory = mkdtempSync(join(tmpdir(), "private-vk-"));
    writeFileSync(join(directory, "transact.vk.json"), file);
    const lines: string[] = [];
    const started = await startPrivate(
      { pool: POOL, wasmHash: word("wasm"), verifyingKeyHash: expected.verifyingKeyHash, artifacts: directory, traderCode: null },
      { pool, client: chain.client(), sender: startRelayer({ pool: POOL, relayer: keypairEnvelopeSigner(relayer), service: null }, { pool, client: chain.client() }), relyingParty: { rpId: "localhost", rpName: "Sync", origins: [ORIGIN] }, payIn: null, log: (line) => lines.push(line) });
    expect(started).toBeNull();
    expect(lines).toEqual(["private: off, CONTRACT_NOT_FOUND "]);
    rmSync(directory, { recursive: true });
  });

  it("is taken only with the expected code, key and coins", async () => {
    expect(await checkPool(reading(), PASSPHRASE, expected)).toMatchObject({ maxPayIn: [5n, 6n], maxTotal: [7n, 8n] });
    for (const wrong of [
      reading({ wasmHash: word() }), reading({ verifier: null }), reading({ verifier: verifyingKeyVal(Buffer.from(JSON.stringify({ ...key, beta: "99".repeat(192) }))) }),
      reading({ config: config([TEST_DOLLAR, XLM.contract]) }), reading({ config: null }),
    ]) await expect(checkPool(wrong, PASSPHRASE, expected)).rejects.toThrow("ENV_INVALID");
    await expect(checkPool(reading(), PASSPHRASE, { ...expected, verifyingKeyHash: word() })).rejects.toThrow("ENV_INVALID");
  });
});

describe("notes and settings", () => {
  it("answers every caller alike and states who sees what", async () => {
    const [a, b] = await Promise.all([call(app, alice, "GET", "/v1/private/notes?from=0"), call(app, mallory, "GET", "/v1/private/notes?from=0")]);
    expect(a.statusCode, a.body).toBe(200);
    expect(a.body).toBe(b.body);
    expect(a.json()).toMatchObject({ count: 1, notes: [{ position: 0 }] });
    const shown = await call(app, alice, "GET", "/v1/private/config");
    expect(shown.statusCode, shown.body).toBe(200);
    expect(shown.json()).toMatchObject({ pool: POOL, relayer: { address: relayer.publicKey(), feeAtoms: "0" }, swap: { on: true } });
    expect(shown.json().facts.notice).toContain("server learns");
  });
});

describe("an emailed-code session", () => {
  it("is refused everything that could move money, and nothing is sent", async () => {
    const thief = await createActor(pool, "Thief");
    await pool.query("UPDATE sessions SET method = 'EMAIL' WHERE token_hash = $1", [sha256(thief.token)]);
    const before = chain.sent.length;
    const attempts: [string, unknown][] = [
      ["/v1/private/relay", transact()], ["/v1/private/relay", exit()],
      ["/v1/private/receiving-key", { owner: word(), viewPublic: word(), proof: { kind: "WALLET", address: Keypair.random().publicKey(), signature: "a" } }],
      ["/v1/private/pay-in", { asset: 1, amountAtoms: "1", oc: word(), sealed: sealedBytes() }],
      ["/v1/private/swap/quote", { giveAsset: 1, giveAtoms: "100", getAsset: 2, oc: word(), sealed: sealedBytes() }],
      ["/v1/private/swap", { quoteId: randomUUID(), pool: POOL, spend: spend() }],
      ["/v1/private/address/prepare", { publicKey: Keypair.random().publicKey(), dollar: false }],
    ];
    for (const [path, body] of attempts) {
      const response = await call(app, thief, "POST", path, body);
      expect([path, response.statusCode, response.json().error?.code]).toEqual([path, 403, "CONFIRMATION_REQUIRED"]);
    }
    expect(chain.sent.length).toBe(before);
  });
});

describe("the relayer", () => {
  it("sends once and answers a repeat the same way, without sending again", async () => {
    const body = transact();
    const before = chain.sent.length;
    const first = await relay(alice, body);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().state).toBe("CONFIRMED");
    const again = await Promise.all([relay(alice, body), relay(bob, body)]);
    for (const answer of again) expect(answer.body).toBe(first.body);
    expect(chain.sent.length).toBe(before + 1);
  });

  it("finds a send whose answer was lost, and does not send another for the same notes", async () => {
    chain.send = "LOSE";
    const body = spend();
    expect((await relay(alice, transact(body))).json().state).toBe("CONFIRMED");
    chain.send = "APPLY";
    const other = await relay(alice, transact(spend({ inputs: { 1: body.inputs[1]! } })));
    expect(other.json().error?.code).toBe("PAYMENT_ALREADY_MADE");
  });

  it("holds an unanswered send as open until its time has passed, then lets the same spend be sent again", async () => {
    chain.send = "DROP";
    const body = spend();
    const before = chain.sent.length;
    expect((await relay(alice, transact(body))).json().state).toBe("PENDING");
    expect((await relay(alice, transact(body))).json().state).toBe("PENDING");
    expect((await relay(alice, transact(spend()))).json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
    expect(chain.sent.length).toBe(before + 1);
    chain.send = "APPLY";
    chain.now += 120;
    const again = await relay(alice, transact({ ...body, side: { ...body.side, deadline: chain.now + 90 } }));
    expect(again.json().state).toBe("CONFIRMED");
    expect((await pool.query("SELECT 1 FROM private_sends WHERE state = 'PENDING' OR signed_xdr IS NOT NULL")).rowCount).toBe(0);
  });

  it("sends nothing for a request of the wrong shape", async () => {
    const before = chain.sent.length;
    const g = Keypair.random().publicKey();
    const wrong: unknown[] = [
      { ...transact(), pool: StrKey.encodeContract(randomBytes(32)) },
      transact(spend({ side: { requireLeaf: word() } })),
      transact(spend({ side: { fee: "1", relayer: relayer.publicKey() } })),
      transact(spend({ side: { relayer: g } })),
      transact(spend({ side: { recipient: g } })),
      transact(spend({ inputs: { 5: word(1).replace(/^.{48}/, "0".repeat(48)) } })),
      transact(spend({ side: { deadline: chain.now + 5000 } })),
      transact(spend({ side: { deadline: chain.now - 1 } })),
      { kind: "TRANSACT", pool: POOL, spend: spend(), xdr: "AAAA" },
    ];
    for (const body of wrong) {
      const response = await relay(alice, body);
      expect(response.statusCode, response.body).toBeGreaterThanOrEqual(400);
      expect(response.statusCode).toBeLessThan(500);
    }
    expect(chain.sent.length).toBe(before);
  });

  it("sends nothing for a call that needs somebody's authorization", async () => {
    chain.asksAuth = true;
    const before = chain.sent.length;
    for (const body of [transact(), exit()]) expect((await relay(alice, body)).json().error?.code).toBe("PAYMENT_REFUSED");
    expect(chain.sent.length).toBe(before);
  });

  it("after a restart, looks the saved hash up and does not send it again", async () => {
    chain.send = "DROP";
    const body = transact();
    const before = chain.sent.length;
    const first = (await relay(alice, body)).json() as { state: string; txHash: string };
    expect(first.state).toBe("PENDING");
    // What a crash between saving and hearing back leaves behind, seen by a process that remembers nothing.
    const restarted = await server();
    expect((await call(restarted, alice, "POST", "/v1/private/relay", body)).json()).toEqual(first);
    expect((await call(restarted, alice, "POST", "/v1/private/relay", transact())).json().error?.code).toBe("RATE_LIMITED");
    expect(chain.sent.length).toBe(before + 1);
    chain.now += 120;
    expect((await call(restarted, alice, "POST", "/v1/private/relay", transact({ ...spend(), side: { ...body.spend.side, deadline: chain.now + 90 } }))).json().state).toBe("PENDING");
    chain.now += 120;
    await restarted.close();
  });

  it("has one transaction in flight for the fee account, even with two servers", async () => {
    chain.send = "DROP";
    const other = await server();
    const before = chain.sent.length;
    const answers = await Promise.all([relay(alice, transact()), call(other, bob, "POST", "/v1/private/relay", transact())]);
    expect(chain.sent.length).toBe(before + 1);
    expect(answers.map((r) => r.json().state ?? "REFUSED").sort()).toEqual(["PENDING", "REFUSED"]);
    chain.now += 120;
    await other.close();
  });

  it("lets the way out through when the prover does not work", async () => {
    const broken = await server({ hashes: { nullifier: async () => { throw new Error("no prover"); } } });
    expect((await call(broken, alice, "POST", "/v1/private/relay", exit())).json().state).toBe("CONFIRMED");
    await broken.close();
  });

  it("counts a new address's reserve in the day's budget", async () => {
    const stroops = async () => BigInt((await pool.query<{ stroops: string }>("SELECT coalesce(sum(stroops), 0) AS stroops FROM private_budget")).rows[0]!.stroops);
    const key = Keypair.random();
    const ask = { publicKey: key.publicKey(), dollar: true };
    const { sequence, maxTime, txHash } = (await call(app, bob, "POST", "/v1/private/address/prepare", ask)).json() as { sequence: string; maxTime: number; txHash: string };
    const before = await stroops();
    await call(app, bob, "POST", "/v1/private/address", { ...ask, sequence, maxTime, signature: Buffer.from(key.sign(Buffer.from(txHash, "hex"))).toString("hex") });
    // 1.5 XLM of reserve and four operations' fee.
    expect(await stroops() - before).toBe(15_040_000n);
  });

  it("limits each person, and never the open exit", async () => {
    const tight = await server({ limits: { relay: 1, quote: 1, swap: 1, address: 1, home: 1 } });
    expect((await call(tight, bob, "POST", "/v1/private/relay", transact())).json().state).toBe("CONFIRMED");
    expect((await call(tight, bob, "POST", "/v1/private/relay", transact())).json().error?.code).toBe("QUOTA_EXCEEDED");
    for (let i = 0; i < 3; i++) expect((await call(tight, bob, "POST", "/v1/private/relay", exit())).json().state).toBe("CONFIRMED");
    await tight.close();
  });

  it("stops at the day's budget, keeping the last part for open exits", async () => {
    const used = (await pool.query<{ sends: number }>("SELECT sends FROM private_budget")).rows[0]!.sends;
    const tight = await server({ budget: { maxSends: Math.ceil((used + 1) / 0.8), maxStroops: 10n ** 10n, maxFeeStroops: 30_000_000n } });
    const results: string[] = [];
    for (let i = 0; i < 4; i++) results.push((await call(tight, alice, "POST", "/v1/private/relay", transact())).json().error?.code ?? "SENT");
    expect(results.at(-1)).toBe("QUOTA_EXCEEDED");
    expect((await call(tight, alice, "POST", "/v1/private/relay", exit())).json().state).toBe("CONFIRMED");
    await tight.close();
  });
});

describe("a swap with the test trader", () => {
  const quote = async (actor: Actor, give = 100) => {
    const ask = { giveAsset: 1, giveAtoms: String(give), getAsset: 2, oc: word(), sealed: sealedBytes() };
    const response = await call(app, actor, "POST", "/v1/private/swap/quote", ask);
    expect(response.statusCode, response.body).toBe(200);
    return response.json() as { quoteId: string; getAtoms: string; makeLeaf: string; requireLeaf: string; deadline: number };
  };
  const half = (q: Awaited<ReturnType<typeof quote>>, over: { side?: Record<string, unknown>; inputs?: Partial<Record<number, string>>; proof?: string } = {}) => spend({
    ...(over.proof && { proof: over.proof }),
    inputs: { 3: q.makeLeaf, ...over.inputs },
    side: { deadline: q.deadline, requireLeaf: q.requireLeaf, sealed: [`aa${sealedBytes().slice(2)}`, sealedBytes()], ...over.side },
  });

  it("rounds down, and refuses what comes to nothing", async () => {
    expect((await quote(alice, 109)).getAtoms).toBe("10");
    const none = await call(app, alice, "POST", "/v1/private/swap/quote", { giveAsset: 1, giveAtoms: "9", getAsset: 2, oc: word(), sealed: sealedBytes() });
    expect(none.json().error?.code).toBe("AMOUNT_OUT_OF_RANGE");
  });

  it("sends both halves in one call, once per quote", async () => {
    const q = await quote(alice);
    const body = { quoteId: q.quoteId, pool: POOL, spend: half(q) };
    const before = chain.sent.length;
    const done = await call(app, alice, "POST", "/v1/private/swap", body);
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().state).toBe("CONFIRMED");
    expect(chain.sent.at(-1)!.fn).toBe("swap");
    expect((await call(app, alice, "POST", "/v1/private/swap", body)).body).toBe(done.body);
    expect((await call(app, alice, "POST", "/v1/private/swap", { ...body, spend: half(q) })).statusCode).toBe(404);
    expect(chain.sent.length).toBe(before + 1);
  });

  it("makes no half for the trader unless the asker's half is exactly the quoted one", async () => {
    const q = await quote(alice);
    const before = halves;
    const send = (body: ReturnType<typeof half>, actor = alice) => call(app, actor, "POST", "/v1/private/swap", { quoteId: q.quoteId, pool: POOL, spend: body });
    expect((await send(half(q), mallory)).statusCode).toBe(404);
    for (const bad of [
      half(q, { inputs: { 3: word() } }), half(q, { side: { requireLeaf: word() } }), half(q, { side: { requireLeaf: null } }),
      half(q, { side: { deadline: q.deadline + 1 } }), half(q, { side: { recipient: Keypair.random().publicKey() } }),
      half(q, { inputs: { 5: word() } }), half(q, { side: { sealed: [sealedBytes(), sealedBytes()] } }),
    ]) expect((await send(bad)).json().error?.code).toBe("REQUEST_INVALID");
    expect(halves).toBe(before);
    // A wrong proof uses the quote up and still costs the trader no proof.
    expect((await send(half(q, { proof: "ee".repeat(96) }))).json().error?.code).toBe("PAYMENT_REFUSED");
    expect((await send(half(q))).statusCode).toBe(404);
    expect(halves).toBe(before);
  });

  it("takes the trader's half whichever place its change is in", async () => {
    changeFirst = true;
    const q = await quote(alice);
    expect((await call(app, alice, "POST", "/v1/private/swap", { quoteId: q.quoteId, pool: POOL, spend: half(q) })).json().state).toBe("CONFIRMED");
  });

  it("gives the trader its notes back when nothing was sent", async () => {
    // A server of its own, so that no other test's quote holds the fake trader's one note.
    const own = await server();
    const quote = async () => (await call(own, alice, "POST", "/v1/private/swap/quote", { giveAsset: 1, giveAtoms: "100", getAsset: 2, oc: word(), sealed: sealedBytes() }))
      .json() as { quoteId: string; getAtoms: string; makeLeaf: string; requireLeaf: string; deadline: number };
    for (const fail of [() => { chain.asksAuth = true; }, () => { chain.down = true; }]) {
      chain.asksAuth = chain.down = false;
      const q = await quote();
      fail();
      const [sent, back] = [chain.sent.length, dropped];
      expect((await call(own, alice, "POST", "/v1/private/swap", { quoteId: q.quoteId, pool: POOL, spend: half(q) })).statusCode).toBeGreaterThanOrEqual(400);
      expect([chain.sent.length, dropped]).toEqual([sent, back + 1]);
    }
    chain.asksAuth = chain.down = false;
    // And the note is free to be promised again.
    expect((await quote()).quoteId).toBeDefined();
    await own.close();
  });

  it("lets a quote run out", async () => {
    let clock = Date.now();
    const timed = await server({ now: () => clock });
    const ask = () => ({ giveAsset: 1, giveAtoms: "100", getAsset: 2, oc: word(), sealed: sealedBytes() });
    const q = (await call(timed, alice, "POST", "/v1/private/swap/quote", ask())).json() as Awaited<ReturnType<typeof quote>>;
    expect((await call(timed, bob, "POST", "/v1/private/swap/quote", ask())).json().error?.code).toBe("NOT_ENOUGH_FUNDS");
    clock += 121_000;
    expect((await call(timed, alice, "POST", "/v1/private/swap", { quoteId: q.quoteId, pool: POOL, spend: half(q) })).statusCode).toBe(404);
    expect((await call(timed, bob, "POST", "/v1/private/swap/quote", ask())).statusCode).toBe(200);
    await timed.close();
  });

  it("does not promise one note twice", async () => {
    const back = dropped;
    await quote(alice);
    const second = await call(app, bob, "POST", "/v1/private/swap/quote", { giveAsset: 1, giveAtoms: "100", getAsset: 2, oc: word(), sealed: sealedBytes() });
    expect(second.json().error?.code).toBe("NOT_ENOUGH_FUNDS");
    expect(dropped).toBe(back);
  });
});

describe("pay-in", () => {
  it("asks the passkey for exactly the pool's pay_in with the token's transfer under it, within the cap", async () => {
    const body = { asset: 2, amountAtoms: "500", oc: word(), sealed: sealedBytes() };
    expect((await call(app, alice, "POST", "/v1/private/pay-in", { ...body, amountAtoms: "1000001" })).json().error?.code).toBe("AMOUNT_OUT_OF_RANGE");
    expect((await call(app, bob, "POST", "/v1/private/pay-in", body)).json().error?.code).toBe("MEMBER_ACCOUNT_MISSING");
    await call(app, alice, "POST", "/v1/private/pay-in", body);
    const asked = prepared.at(-1) as unknown as { contract: string; fn: string; args: xdr.ScVal[]; sub: { contract: string; fn: string }[] };
    expect([asked.contract, asked.fn, asked.args.length]).toEqual([POOL, "pay_in", 5]);
    expect(asked.sub.map((s) => [s.contract, s.fn])).toEqual([[TEST_DOLLAR, "transfer"]]);
    expect((await call(app, mallory, "POST", "/v1/private/pay-in/signature", { operationId: randomUUID(), credentialId: "a", clientDataJSON: "a", authenticatorData: "a", signature: "a" })).statusCode).toBe(404);
  });
});

describe("receiving keys", () => {
  const passkeyId = async () => {
    const made = authenticator.register({ challenge: "x" });
    const data = Buffer.from(made.attestationObject, "base64url");
    const at = data.indexOf(Buffer.from(made.credentialId, "base64url"));
    // The COSE key follows the credential id: its two coordinates are the last two 32-byte strings.
    const cose = data.subarray(at + Buffer.from(made.credentialId, "base64url").length);
    const coordinate = (label: number) => cose.subarray(cose.indexOf(Buffer.from([label, 0x58, 0x20])) + 3).subarray(0, 32);
    await pool.query("INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role) VALUES ($1,$2,$3,'EMULATOR','OWNER')",
      [made.credentialId, alice.id, Buffer.concat([Buffer.from([4]), coordinate(0x21), coordinate(0x22)])]);
    return made.credentialId;
  };
  const signedBy = (credentialId: string, owner: string, viewPublic: string, account = smartAccount) => {
    const challenge = createHash("sha256").update(receivingKeyMessage(PASSPHRASE, account, owner, viewPublic)).digest("base64url");
    const { credentialId: id, ...rest } = authenticator.get(credentialId, challenge);
    return { owner, viewPublic, proof: { kind: "PASSKEY", credentialId: id, ...rest } };
  };
  const put = (actor: Actor, body: unknown) => call(app, actor, "POST", "/v1/private/receiving-key", body);
  const contact = (a: Actor, b: Actor) => {
    const [low, high] = [a.id, b.id].sort();
    return pool.query("INSERT INTO contacts (a, b) VALUES ($1,$2)", [low, high]);
  };

  it("keeps a key only under the account's passkey over exactly those bytes, and gives it to contacts alone", async () => {
    const credential = await passkeyId();
    const first = signedBy(credential, word(), word());
    const forged = { ...signedBy(credential, word(), word()), owner: word() };
    expect((await put(alice, forged)).json().error?.code).toBe("SIGNATURE_INVALID");
    expect((await put(alice, signedBy(credential, word(), word(), StrKey.encodeContract(randomBytes(32))))).json().error?.code).toBe("SIGNATURE_INVALID");
    const saved = await put(alice, first);
    expect(saved.statusCode, saved.body).toBe(200);
    expect((await call(app, alice, "GET", "/v1/private/receiving-key")).json().key).toMatchObject({ account: smartAccount, owner: first.owner });

    const read = () => call(app, bob, "GET", `/v1/private/contacts/${alice.id}/receiving-key`);
    expect((await read()).statusCode).toBe(404);
    await contact(alice, bob);
    expect((await read()).json()).toMatchObject({ account: smartAccount, owner: first.owner, proof: first.proof });

    // Replaced, the old one cannot be put back with its old signature.
    const second = signedBy(credential, word(), word());
    expect((await put(alice, second)).statusCode).toBe(200);
    expect((await put(alice, first)).json().error?.code).toBe("SIGNATURE_INVALID");
    expect((await read()).json().owner).toBe(second.owner);
    await pool.query("INSERT INTO blocks (blocker, blocked) VALUES ($1,$2)", [alice.id, bob.id]);
    expect((await read()).statusCode).toBe(404);
    await pool.query("DELETE FROM blocks");
  });

  it("takes a wallet's signature only from a member without an account, signing with their way in", async () => {
    const wallet = Keypair.random();
    const owner = word(), viewPublic = word();
    const signature = (by: Keypair) => Buffer.from(by.sign(createHash("sha256").update(`Stellar Signed Message:\n${Buffer.from(receivingKeyMessage(PASSPHRASE, by.publicKey(), owner, viewPublic)).toString("base64")}`).digest())).toString("base64");
    const body = { owner, viewPublic, proof: { kind: "WALLET", address: wallet.publicKey(), signature: signature(wallet) } };
    expect((await put(bob, body)).json().error?.code).toBe("SIGNATURE_INVALID");
    await pool.query("INSERT INTO login_methods (id, user_id, kind, lookup, address) VALUES ($1,$2,'WALLET',$3,$4)", [randomUUID(), bob.id, sha256(wallet.publicKey()), wallet.publicKey()]);
    expect((await put(alice, body)).json().error?.code).toBe("SIGNATURE_INVALID");
    const saved = await put(bob, body);
    expect(saved.statusCode, saved.body).toBe(200);
    expect((await call(app, alice, "GET", `/v1/private/contacts/${bob.id}/receiving-key`)).statusCode).toBe(200);
    await pool.query("UPDATE login_methods SET removed_at = now() WHERE user_id = $1", [bob.id]);
    expect((await call(app, alice, "GET", `/v1/private/contacts/${bob.id}/receiving-key`)).statusCode).toBe(404);
  });

  it("puts a notice with no amount into the direct chat of two contacts", async () => {
    const [low, high] = [alice.id, bob.id].sort();
    await pool.query("INSERT INTO direct_chats (id, a, b) VALUES ($1,$2,$3)", [randomUUID(), low, high]);
    const response = await call(app, alice, "POST", "/v1/private/notice", { personId: bob.id });
    expect(response.statusCode, response.body).toBe(200);
    expect((await pool.query("SELECT body FROM direct_messages")).rows).toEqual([{ body: "Sent you a private payment" }]);
    expect((await call(app, mallory, "POST", "/v1/private/notice", { personId: bob.id })).statusCode).toBe(404);
    expect((await call(app, alice, "POST", "/v1/private/notice", { personId: bob.id, amountAtoms: "1" })).statusCode).toBe(400);
  });
});

describe("a one-time address", () => {
  const make = async (dollarLine: boolean, key = Keypair.random()) => {
    const ask = { publicKey: key.publicKey(), dollar: dollarLine };
    const response = await call(app, mallory, "POST", "/v1/private/address/prepare", ask);
    return { key, ask, response };
  };

  it("is made only of the four allowed operations, signed by the new key, and paid for by the relayer", async () => {
    const { key, ask, response } = await make(true);
    expect(response.statusCode, response.body).toBe(200);
    const { sequence, maxTime, txHash } = response.json() as { sequence: string; maxTime: number; txHash: string };
    const signature = Buffer.from(key.sign(Buffer.from(txHash, "hex"))).toString("hex");
    const bad = await call(app, mallory, "POST", "/v1/private/address", { ...ask, sequence, maxTime, signature: "ab".repeat(64) });
    expect(bad.json().error?.code).toBe("SIGNATURE_INVALID");
    const before = chain.sent.length;
    const done = await call(app, mallory, "POST", "/v1/private/address", { ...ask, sequence, maxTime, signature });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toEqual({ state: "CONFIRMED", txHash });
    expect(chain.sent.length).toBe(before + 1);
  });

  it("is refused when the operations hold anything else", async () => {
    extraOperation = true;
    expect((await make(false)).response.json().error?.code).toBe("PAYMENT_REFUSED");
  });
});

describe("a one-time address's own calls", () => {
  const paying = (amount = "500") => ({ kind: "PAY_IN", asset: 1, amountAtoms: amount, oc: word(), sealed: sealedBytes() });
  const lending = { kind: "LEND", asset: 1, amountAtoms: "700" };
  const back = { kind: "WITHDRAW", asset: 1, amountAtoms: null };
  type Body = { publicKey: string; call: unknown; entry: string };
  async function signed(key: Keypair, what: unknown, on = app, actor = mallory): Promise<Body> {
    const ready = await call(on, actor, "POST", "/v1/private/address/call/prepare", { publicKey: key.publicKey(), call: what });
    expect(ready.statusCode, ready.body).toBe(200);
    const { entry, latestLedger } = ready.json() as { entry: string; latestLedger: number };
    const done = await authorizeEntry(xdr.SorobanAuthorizationEntry.fromXdr(entry, "base64"), key, latestLedger + 60, PASSPHRASE);
    return { publicKey: key.publicKey(), call: what, entry: done.toXdr("base64") };
  }
  const send = (body: unknown, on = app, actor = mallory) => call(on, actor, "POST", "/v1/private/address/call", body);
  const answered = async (body: unknown, on = app) => {
    const response = await send(body, on);
    return response.json().state ?? response.json().error?.code;
  };

  it("are built here, signed by the address alone, sent by the relayer, and sent once", async () => {
    const key = Keypair.random();
    for (const what of [paying(), lending, back]) {
      const body = await signed(key, what);
      const before = chain.sent.length;
      const [first, again] = [await send(body), await send(body)];
      expect(first.json().state, first.body).toBe("CONFIRMED");
      expect(again.body).toBe(first.body);
      expect(chain.sent.length).toBe(before + 1);
    }
    expect(chain.sent.slice(-3).map((s) => s.fn)).toEqual(["pay_in", "submit", "submit"]);
    const kinds = await pool.query<{ kind: string }>("SELECT DISTINCT kind FROM private_sends WHERE kind LIKE 'ADDRESS\\_%' ORDER BY kind");
    expect(kinds.rows.map((r) => r.kind)).toEqual(["ADDRESS_CALL", "ADDRESS_EXIT"]);
  });

  it("refuses a signature of anything but that very call by that very key, and any other call", async () => {
    const [key, other] = [Keypair.random(), Keypair.random()];
    const body = await signed(key, paying("500"));
    const before = chain.sent.length;
    for (const wrong of [{ ...body, call: { ...(body.call as object), amountAtoms: "501" } }, { ...body, publicKey: other.publicKey() }, { ...body, call: lending }]) {
      expect(await answered(wrong)).toBe("SIGNATURE_INVALID");
    }
    expect((await send({ ...body, call: { kind: "transfer", asset: 1, amountAtoms: "1" } })).statusCode).toBe(400);
    expect(chain.sent.length).toBe(before);
  });

  it("lends and brings back only while the lending pool runs the reviewed code", async () => {
    const key = Keypair.random();
    const body = await signed(key, lending);
    chain.poolCode = "ab".repeat(32);
    const before = chain.sent.length;
    expect((await send(body)).statusCode).toBeGreaterThanOrEqual(400);
    expect(chain.sent.length).toBe(before);
    chain.poolCode = PINNED_POOL_CODE;
  });

  it("is not for a mailbox alone", async () => {
    const thief = await createActor(pool, "Thief2");
    await pool.query("UPDATE sessions SET method = 'EMAIL' WHERE token_hash = $1", [sha256(thief.token)]);
    const body = await signed(Keypair.random(), paying());
    expect((await send(body, app, thief)).json().error?.code).toBe("CONFIRMATION_REQUIRED");
  });

  it("with the switch off, only brings home, and only for an address a group knows a private member by", async () => {
    const key = Keypair.random();
    const off = await testServer(pool, { ports: { private: { ...offPrivate, ...oneTimeCalls({
      pool, client: chain.client(), sender: createSender({ pool, client: chain.client(), reader: chain.reader(), signer: keypairEnvelopeSigner(relayer), budget: BUDGET, poll: { attempts: 2, intervalMs: 1 } }),
      counts: personCounts(PERSON_LIMITS), privatePool: POOL, enabled: false,
    }) } } });
    const home = [await signed(key, paying()), await signed(key, back)];
    const out = await signed(key, lending);
    for (const body of home) expect(await answered(body, off)).toBe("ROUTE_NOT_FOUND");
    const group = randomUUID();
    await pool.query("INSERT INTO groups (id, name, chain_group_id, created_by) VALUES ($1, 'g', $2, $3)", [group, randomBytes(32).toString("hex"), mallory.id]);
    await pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1, $2, 'MEMBER', 'ACTIVE')", [group, mallory.id]);
    await pool.query("UPDATE memberships SET member_address = $2, member_address_at = now() WHERE group_id = $1", [group, key.publicKey()]);
    for (const body of home) expect(await answered(body, off)).toBe("CONFIRMED");
    expect(await answered(out, off)).toBe("ROUTE_NOT_FOUND");
    await off.close();
  });

  it("keeps the day's last part for what comes home", async () => {
    const used = (await pool.query<{ sends: number }>("SELECT sends FROM private_budget")).rows[0]!.sends;
    const tight = await server({ budget: { maxSends: Math.floor(used / 0.8), maxStroops: 10n ** 10n, maxFeeStroops: 30_000_000n } });
    const key = Keypair.random();
    expect(await answered(await signed(key, lending, tight), tight)).toBe("QUOTA_EXCEEDED");
    expect(await answered(await signed(key, back, tight), tight)).toBe("CONFIRMED");
    await tight.close();
  });

  it("closes only an empty address, under its own signature", async () => {
    const key = Keypair.random();
    const ask = { publicKey: key.publicKey(), dollar: false };
    chain.accounts.add(key.publicKey());
    chain.balances.set(key.publicKey(), 1n);
    const full = await call(app, mallory, "POST", "/v1/private/address/close/prepare", ask);
    expect(full.json().error?.code, full.body).toBe("PAYMENT_REFUSED");
    chain.balances.set(key.publicKey(), 0n);
    const { sequence, maxTime, txHash } = (await call(app, mallory, "POST", "/v1/private/address/close/prepare", ask)).json() as { sequence: string; maxTime: number; txHash: string };
    const body = { ...ask, sequence, maxTime, signature: Buffer.from(key.sign(Buffer.from(txHash, "hex"))).toString("hex") };
    const before = chain.sent.length;
    expect((await call(app, mallory, "POST", "/v1/private/address/close", { ...body, signature: "ab".repeat(64) })).json().error?.code).toBe("SIGNATURE_INVALID");
    // Money arriving after the transaction was prepared would go to the relayer with the merge.
    chain.balances.set(key.publicKey(), 1n);
    expect((await call(app, mallory, "POST", "/v1/private/address/close", body)).json().error?.code).toBe("PAYMENT_REFUSED");
    chain.balances.set(key.publicKey(), 0n);
    const done = await call(app, mallory, "POST", "/v1/private/address/close", body);
    expect(done.json(), done.body).toEqual({ state: "CONFIRMED", txHash });
    expect(chain.sent.length).toBe(before + 1);
  });
});

describe("what is kept", () => {
  it("ties no person to a nullifier, note, hash or amount, in any table or log line", async () => {
    const carol = await createActor(pool, "Carol");
    logs.length = 0;
    const body = spend({ side: { recipient: Keypair.random().publicKey() }, inputs: { 5: "0".repeat(58) + "0f4241" } });
    const out = exit();
    const sent = [await relay(carol, transact(body)), await relay(carol, out)];
    for (const response of sent) expect(response.json().state, response.body).toBe("CONFIRMED");
    const own = await server();
    const quoted = (await call(own, carol, "POST", "/v1/private/swap/quote", { giveAsset: 1, giveAtoms: "424240", getAsset: 2, oc: word(), sealed: sealedBytes() }))
      .json() as { quoteId: string; makeLeaf: string; requireLeaf: string; deadline: number };
    const swapped = spend({ inputs: { 3: quoted.makeLeaf }, side: { deadline: quoted.deadline, requireLeaf: quoted.requireLeaf, sealed: [`aa${sealedBytes().slice(2)}`, sealedBytes()] } });
    sent.push(await call(own, carol, "POST", "/v1/private/swap", { quoteId: quoted.quoteId, pool: POOL, spend: swapped }));
    expect(sent[2]!.json().state, sent[2]!.body).toBe("CONFIRMED");
    const key = Keypair.random();
    const ask = { publicKey: key.publicKey(), dollar: false };
    const made = (await call(app, carol, "POST", "/v1/private/address/prepare", ask)).json() as { sequence: string; maxTime: number; txHash: string };
    sent.push(await call(app, carol, "POST", "/v1/private/address", {
      ...ask, sequence: made.sequence, maxTime: made.maxTime, signature: Buffer.from(key.sign(Buffer.from(made.txHash, "hex"))).toString("hex"),
    }));
    expect(sent[3]!.json().state, sent[3]!.body).toBe("CONFIRMED");
    // A refusal's log line is as quiet.
    expect((await relay(carol, transact(body.inputs[1] ? spend({ inputs: { 1: body.inputs[1] } }) : body))).statusCode).toBe(409);
    await own.close();
    const private_ = [
      ...swapped.inputs.slice(1, 5), ...swapped.side.sealed, quoted.requireLeaf, "424240", key.publicKey(),
      ...body.inputs.slice(1, 5), ...body.side.sealed, body.side.recipient!, out.exit.nk, out.exit.rho, out.exit.amount, out.exit.to,
      word(`nf${out.exit.nk}${out.exit.rho}${out.exit.position}`), ...sent.map((r) => r.json().txHash as string),
    ];
    const who = [carol.id, sha256(carol.token), carol.token];

    const text = logs.join("\n");
    expect(logs.length).toBeGreaterThan(0);
    for (const value of private_) expect(text.includes(value), "a private value in the log").toBe(false);

    const tables = (await pool.query<{ name: string }>("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")).rows;
    for (const { name } of tables) {
      const rows = (await pool.query<{ row: string }>(`SELECT row_to_json(t)::text AS row FROM "${name}" t`)).rows;
      for (const { row } of rows) {
        const names = who.some((value) => row.includes(value));
        const holds = private_.some((value) => row.includes(value));
        expect(names && holds, `${name} ties a person to a private value`).toBe(false);
      }
    }
    // Nor the request's digest beside the person, which the ledger's copy would later match.
    expect((await pool.query("SELECT 1 FROM api_idempotency WHERE scope LIKE '%private%' OR response::text LIKE '%txHash%'")).rowCount).toBe(0);
    const columns = (await pool.query<{ c: string }>("SELECT column_name AS c FROM information_schema.columns WHERE table_name IN ('private_sends', 'private_budget')")).rows.map((r) => r.c);
    expect(columns.filter((c) => /user|session|owner|person|amount|_at$/.test(c))).toEqual([]);
  });
});

/** Skipped unless SYNC_PRIVATE_ARTIFACTS names the built prover's folder. */
const artifacts = process.env.SYNC_PRIVATE_ARTIFACTS ?? "";

describe.skipIf(!artifacts || !existsSync(join(artifacts, "manifest.json")))("with the real prover (skipped unless SYNC_PRIVATE_ARTIFACTS is set)", () => {
  it("relays a payment and swaps with the trader, each proof checked by the pool it is sent to", async () => {
    const { prover, verifyingKey } = await loadArtifacts(artifacts);
    const code = newRecoveryCode();
    const ledger: { leaf: string; sealed: Uint8Array }[] = [];
    const fixture = new Chain();
    const contractAt = POOL;
    const target = { passphrase: PASSPHRASE, pool: contractAt, verifyingKey };
    const walletOf = (from = newRecoveryCode()): Wallet => ({ prover, target, secrets: WalletSecrets.fromCode(from) });
    const root = () => prover.root(ledger.map((n) => n.leaf));
    let held = await root();

    const hex = (value: unknown) => Buffer.from(value as Uint8Array).toString("hex");
    const i128 = (value: bigint) => xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: value }));
    const map = (fields: [string, xdr.ScVal][]) => xdr.ScVal.scvMap(fields.map(([name, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val })));
    const wasmHash = word("real wasm");
    const stored = (name: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name)]), val });
    fixture.real = {
      instance: xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(), contract: Address.fromString(contractAt).toScAddress(), key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
        val: xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableWasm(new xdr.Hash(Buffer.from(wasmHash, "hex"))),
          storage: [
            stored("Config", map([
              ["max_pay_in", xdr.ScVal.scvVec([i128(10n ** 12n), i128(10n ** 12n)])], ["max_total", xdr.ScVal.scvVec([i128(10n ** 13n), i128(10n ** 13n)])],
              ["tokens", xdr.ScVal.scvVec([address(XLM.contract), address(TEST_DOLLAR)])],
            ])),
            stored("Verifier", verifyingKeyVal(verifyingKey)),
          ],
        })),
      })),
      view(fn, args) {
        if (fn === "count") return xdr.ScVal.scvU32(ledger.length);
        if (fn === "root") return xdr.ScVal.scvBytes(Buffer.from(held, "hex"));
        if (fn === "is_spent") return xdr.ScVal.scvBool(fixture.spent.has(hex(args[0])));
        if (fn !== "note") return null;
        const note = ledger[args[0] as number]!;
        return map([["leaf", xdr.ScVal.scvBytes(Buffer.from(note.leaf, "hex"))], ["sealed", xdr.ScVal.scvBytes(Buffer.from(note.sealed))]]);
      },
      // What the pool would do with the bytes the server really sent: the proof against the side it names, then the notes.
      async apply(fn, args) {
        expect(["transact", "swap"]).toContain(fn);
        for (const arg of args) {
          const { inputs, proof, side } = scValToNative(arg) as {
            inputs: Uint8Array[]; proof: Record<"a" | "b" | "c", Uint8Array>;
            side: { deadline: bigint; fee: bigint; recipient: string | null; relayer: string | null; require_leaf: Uint8Array | null; sealed: [Uint8Array, Uint8Array] };
          };
          const ext = extOf(PASSPHRASE, contractAt, {
            recipient: side.recipient ?? null, relayer: side.relayer ?? null, fee: side.fee, deadline: Number(side.deadline),
            requireLeaf: side.require_leaf ? hex(side.require_leaf) : null, sealed: side.sealed,
          });
          expect(await prover.verify(verifyingKey, { a: hex(proof.a), b: hex(proof.b), c: hex(proof.c) }, [...inputs.map(hex), ext])).toBe(true);
          ledger.push({ leaf: hex(inputs[3]), sealed: side.sealed[0] }, { leaf: hex(inputs[4]), sealed: side.sealed[1] });
        }
        held = await root();
      },
    };

    const payInTo = async (wallet: Wallet, asset: number, amount: bigint) => {
      const built = await buildPayIn(walletOf(), { asset, amount, to: await ownReceivingKey(wallet) });
      ledger.push({ leaf: built.leaf, sealed: built.sealed });
      held = await root();
    };
    const [mine, theirs] = [walletOf(), walletOf()];
    await payInTo(mine, 1, 100_000n);
    await payInTo(walletOf(code), 2, 50_000n);

    const started = await startPrivate(
      { pool: contractAt, wasmHash, verifyingKeyHash: createHash("sha256").update(verifyingKey).digest("hex"), artifacts, traderCode: code },
      { pool, client: fixture.client(), sender: startRelayer({ pool: contractAt, relayer: keypairEnvelopeSigner(relayer), service: null }, { pool, client: fixture.client() }), relyingParty: { rpId: "localhost", rpName: "Sync", origins: [ORIGIN] }, payIn: null, log: () => {} });
    expect(started).not.toBeNull();
    const served = await testServer(pool, { ports: { private: started!.port } });
    try {
      const post = async (path: string, body: unknown) => {
        const response = await call(served, alice, "POST", path, body);
        expect(response.statusCode, response.body).toBe(200);
        return response.json();
      };
      const scan = async (wallet: Wallet) => {
        const source = {
          head: async () => ({ count: ledger.length, root: held, time: fixture.now }), isSpent: async (nf: string) => fixture.spent.has(nf),
          notes: async (from: number) => ledger.slice(from).map((n, i) => ({ position: from + i, ...n })),
        };
        return walletSync(emptyState(PASSPHRASE, contractAt), { ...wallet, ledger: source, source });
      };
      const body = (spent: Spend) => ({
        proof: spent.proof, inputs: spent.inputs,
        side: { ...spent.side, fee: spent.side.fee.toString(), sealed: spent.side.sealed.map((s) => Buffer.from(s).toString("hex")) },
      });
      const unspent = (state: WalletState, asset: number) => state.notes.filter((n) => n.asset === asset && !n.spent);

      let state = await scan(mine);
      const pay = await buildPayment(mine, state, { to: await ownReceivingKey(theirs), asset: 1, amount: 40_000n, inputs: unspent(state, 1), deadline: fixture.now + 90 });
      expect((await post("/v1/private/relay", { kind: "TRANSACT", pool: contractAt, spend: body(pay.spend) })).state).toBe("CONFIRMED");
      expect(unspent(await scan(theirs), 1).map((n) => n.amount)).toEqual([40_000n]);

      state = await scan(mine);
      const me = await ownReceivingKey(mine);
      const paymentId = new Uint8Array(randomBytes(16));
      const rho = mine.secrets.noteRandom(paymentId, 2);
      const sealed = sealNote({ kind: KIND.swap, asset: 2, amount: 2_000n, rho, sender: me.owner, paymentId, memo: new Uint8Array(0) }, me.viewPublic);
      const quote = await post("/v1/private/swap/quote", { giveAsset: 1, giveAtoms: "20000", getAsset: 2, oc: await prover.oc(me.owner, rho), sealed: Buffer.from(sealed).toString("hex") });
      expect(quote.getAtoms).toBe("2000");
      const half = await buildSpend(mine, state, {
        asset: 1, inputs: unspent(state, 1), deadline: quote.deadline, requireLeaf: quote.requireLeaf, paymentId,
        outputs: [
          { to: { owner: quote.trader.owner, viewPublic: new Uint8Array(Buffer.from(quote.trader.viewPublic, "hex")) }, amount: 20_000n, kind: KIND.swap, rho: quote.trader.rho },
          { to: me, amount: 40_000n, kind: KIND.change },
        ],
      });
      expect(half.spend.inputs[3]).toBe(quote.makeLeaf);
      expect((await post("/v1/private/swap", { quoteId: quote.quoteId, pool: contractAt, spend: body(half.spend) })).state).toBe("CONFIRMED");

      const after = await scan(mine);
      expect([unspent(after, 1).map((n) => n.amount), unspent(after, 2).map((n) => n.amount)]).toEqual([[40_000n], [2_000n]]);
      const trader = await scan(walletOf(code));
      expect([unspent(trader, 1).map((n) => n.amount), unspent(trader, 2).map((n) => n.amount)]).toEqual([[20_000n], [48_000n]]);
    } finally {
      await served.close();
      await started!.close();
    }
  }, 120_000);
});

describe("who is told that a member is private", () => {
  it("tells the group's members, and each only of themselves in their list; an outsider is told nothing", async () => {
    const [hidden, other, outsider] = [await createActor(pool, "Hidden"), await createActor(pool, "Other"), await createActor(pool, "Outsider")];
    const group = randomUUID();
    await pool.query("INSERT INTO groups (id, name, chain_group_id, created_by) VALUES ($1, 'g', $2, $3)", [group, randomBytes(32).toString("hex"), hidden.id]);
    await pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1, $2, 'CREATOR', 'ACTIVE'), ($1, $3, 'MEMBER', 'ACTIVE')", [group, hidden.id, other.id]);
    const address = Keypair.random().publicKey();
    await pool.query("UPDATE memberships SET member_address = $3, member_address_at = now() WHERE group_id = $1 AND user_id = $2", [group, hidden.id, address]);
    const get = async (actor: Actor, path: string) => call(app, actor, "GET", path);

    const seen = (await get(other, `/v1/groups/${group}`)).json() as { members: { userId: string; private?: boolean; smartAccount: string | null }[] };
    expect(seen.members.find((m) => m.userId === hidden.id)).toMatchObject({ private: true, smartAccount: address });
    expect(seen.members.find((m) => m.userId === other.id)).not.toHaveProperty("private");

    const listed = async (actor: Actor) => ((await get(actor, "/v1/groups")).json() as { groups: { id: string; private?: boolean }[] }).groups.find((g) => g.id === group);
    expect(await listed(hidden)).toMatchObject({ private: true });
    expect(await listed(other)).not.toHaveProperty("private");

    const refused = await get(outsider, `/v1/groups/${group}`);
    expect([403, 404]).toContain(refused.statusCode);
    expect(refused.body).not.toContain("private");
    expect(refused.body).not.toContain(address);
    expect(await listed(outsider)).toBeUndefined();
  });
});
