/* eslint-disable @typescript-eslint/no-explicit-any -- test doubles answer in whatever shape a test asks for */
/**
 * TEST DOUBLES: a server, a ledger and a passkey in memory, over the wallet package's own test pool and prover. Nothing
 * here is evidence of anything on a network.
 */
import { p256 } from "@noble/curves/p256";
import { sha256 } from "@noble/hashes/sha2";
import { Account, Keypair, Address, TransactionBuilder, xdr, nativeToScVal } from "@stellar/stellar-sdk";
import { accountOperations } from "@sync-stellar/private-route/account";
import { sealNote } from "../../../../packages/private-wallet/src/sealed.ts";
import { extOf } from "../../../../packages/private-wallet/src/xdr.ts";
import { DoublePool, PASSPHRASE, POOL } from "../../../../packages/private-wallet/test/support/double.ts";
import { Person, USDC, XLM } from "../../../../packages/private-wallet/test/support/wallet.ts";
import { ApiFailure } from "../../src/lib/api.ts";
import type { AccountRule, Chain } from "../../src/lib/private/chain.ts";
import { createPrivateClient } from "../../src/lib/private/client.ts";
import { ARTIFACTS, ASSETS, LENDING, POOL_WASM_SHA256 } from "../../src/lib/private/pins.ts";
import { memoryStore, type Store } from "../../src/lib/private/store.ts";
import type { Api, Signer } from "../../src/lib/private/types.ts";
import { WEBAUTHN_VERIFIER } from "../../src/lib/passkeys.ts";
import { strkey, toBase64Url, authDigest, decodeEntry } from "../../src/lib/signing.ts";

export { DoublePool, Person, PASSPHRASE, POOL, XLM, USDC };
export const HOST = "localhost";
export const ORIGIN = "http://localhost:5173";
export const contractId = (name: string) => strkey(2 << 3, sha256(new TextEncoder().encode(name)));
export const ME = "11111111-1111-4111-8111-111111111111";
export const FRIEND = "22222222-2222-4222-8222-222222222222";
export const RELAYER = Keypair.fromRawEd25519Seed(sha256(new TextEncoder().encode("relayer"))).publicKey();

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (h: string) => Uint8Array.from(h.match(/../g)!, (b) => parseInt(b, 16));

/** A passkey that signs as a browser's authenticator does. */
export class Passkey {
  readonly secret = p256.utils.randomPrivateKey();
  readonly publicKey = p256.getPublicKey(this.secret, false);
  readonly credential = crypto.getRandomValues(new Uint8Array(20));
  readonly credentialId = toBase64Url(this.credential);
  sign(challenge: Uint8Array, origin = ORIGIN) {
    const clientData = new TextEncoder().encode(JSON.stringify({ type: "webauthn.get", challenge: toBase64Url(challenge), origin }));
    const data = new Uint8Array([...sha256(new TextEncoder().encode(HOST)), 0x05, 0, 0, 0, 1]);
    const signature = p256.sign(sha256(new Uint8Array([...data, ...sha256(clientData)])), this.secret).toDERRawBytes();
    return { credentialId: this.credentialId, clientDataJSON: toBase64Url(clientData), authenticatorData: toBase64Url(data), signature: toBase64Url(signature) };
  }
  rule(): AccountRule { return { verifier: WEBAUTHN_VERIFIER, keyData: new Uint8Array([...this.publicKey, ...this.credential]) }; }
}

export function payInEntry(account: string, fields: { asset: number; amount: bigint; oc: string; sealed: string }, pool = POOL): string {
  const token = ASSETS[fields.asset - 1]!.contract;
  const addr = (a: string) => Address.fromString(a).toScVal();
  const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
  const call = (contract: string, fn: string, args: xdr.ScVal[], sub: xdr.SorobanAuthorizedInvocation[] = []) => new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(contract).toScAddress(), functionName: fn, args,
    })),
    subInvocations: sub,
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: Address.fromString(account).toScAddress(), nonce: 7n, signatureExpirationLedger: 1100, signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: call(pool, "pay_in", [addr(account), xdr.ScVal.scvU32(fields.asset), xdr.ScVal.scvU64(fields.amount), xdr.ScVal.scvBytes(unhex(fields.oc)), xdr.ScVal.scvBytes(unhex(fields.sealed))],
      [call(token, "transfer", [addr(account), addr(pool), i128(fields.amount)])]),
  }).toXdr("base64");
}

/** The unsigned entry a node records for a call of a one-time address, written out apart from the client's own. */
export function callEntry(address: string, call: any): string {
  const addr = (a: string) => Address.fromString(a).toScVal();
  const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
  const invoke = (contract: string, fn: string, args: xdr.ScVal[], sub: xdr.SorobanAuthorizedInvocation[] = []) => new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(contract).toScAddress(), functionName: fn, args,
    })),
    subInvocations: sub,
  });
  const token = ASSETS[call.asset - 1]!.contract;
  const amount = BigInt(call.amountAtoms ?? (1n << 63n) - 1n);
  const pays = (to: string) => invoke(token, "transfer", [addr(address), addr(to), i128(amount)]);
  const field = (k: string, v: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: v });
  const root = call.kind === "PAY_IN"
    ? invoke(POOL, "pay_in", [addr(address), xdr.ScVal.scvU32(call.asset), xdr.ScVal.scvU64(amount), xdr.ScVal.scvBytes(unhex(call.oc)), xdr.ScVal.scvBytes(unhex(call.sealed))], [pays(POOL)])
    : invoke(LENDING.pool, "submit", [addr(address), addr(address), addr(address), xdr.ScVal.scvVec([xdr.ScVal.scvMap([
      field("address", addr(token)), field("amount", i128(amount)), field("request_type", xdr.ScVal.scvU32(call.kind === "LEND" ? 0 : 1)),
    ])])], call.kind === "LEND" ? [pays(LENDING.pool)] : []);
  return new xdr.SorobanAuthorizationEntry({
    // The form today's network records.
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(new xdr.SorobanAddressCredentials({
      address: Address.fromString(address).toScAddress(), nonce: BigInt(Math.floor(Math.random() * 1e12)), signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: root,
  }).toXdr("base64");
}

type Handler = (options: { body?: any; params?: Record<string, string>; query?: Record<string, string>; key?: string }) => unknown;

export class World {
  readonly pool: DoublePool;
  readonly store: Store = memoryStore();
  readonly passkey = new Passkey();
  readonly friendKey = new Passkey();
  readonly account = contractId("my account");
  readonly friendAccount = contractId("friend account");
  readonly friend: Person;
  readonly trader: Person;
  readonly rules = new Map<string, AccountRule[]>();
  /** Addresses that exist, with their XLM. */
  readonly balances = new Map<string, bigint>();
  readonly lent = new Map<string, bigint>();
  readonly calls: string[] = [];
  /** Changes an answer, or throws, before the client sees it. `after` runs once the server has done its work. */
  readonly meddle = new Map<string, (answer: any, options: any) => unknown>();
  readonly sent = new Map<string, { state: string; txHash: string }>();
  ledger = 1000;
  verifyingKey = new Uint8Array(0);
  clock = 1_700_000_000_000;
  signs = 0;
  cancelSigning = false;
  readonly handlers: Partial<Record<string, Handler>>;

  constructor(pool = new DoublePool()) {
    this.pool = pool;
    this.friend = new Person(pool);
    this.trader = new Person(pool);
    this.rules.set(this.account, [this.passkey.rule()]);
    this.rules.set(this.friendAccount, [this.friendKey.rule()]);
    let payIn: { asset: number; amount: bigint; oc: string; sealed: string } | null = null;
    let quote: any = null;
    const effect = async (key: string, run: () => Promise<void>) => {
      const found = this.sent.get(key);
      if (found) return found;
      const txHash = hex(sha256(new TextEncoder().encode(key)));
      try {
        await run();
      } catch {
        throw new ApiFailure("PAYMENT_REFUSED", 409);
      }
      const answer = { state: "CONFIRMED", txHash };
      this.sent.set(key, answer);
      return answer;
    };
    const spend = (s: any) => ({ ...s, side: { ...s.side, fee: BigInt(s.side.fee), sealed: s.side.sealed.map(unhex) } });
    this.handlers = {
      privateConfig: () => ({
        network: "TESTNET", pool: POOL, wasmHash: POOL_WASM_SHA256, verifyingKeyHash: ARTIFACTS.verifyingKey.sha256,
        assets: ASSETS.map((a) => ({ ...a, maxPayIn: "1000000000", maxTotal: "100000000000" })),
        relayer: { address: RELAYER, feeAtoms: "0" },
        swap: { on: true, label: "test", price: { testDollarAtoms: "1", xlmAtoms: "10" }, rounding: "down", quoteSeconds: 120 },
        payInOn: true, oneTimeAddressesOn: true, facts: { ledger: [], relayer: [], trader: [], notice: "", openExit: "", oneTimeAddress: "" },
      }),
      privateNotes: async ({ query }) => {
        const from = Number(query!.from ?? 0);
        const notes = await this.pool.notes(from);
        return { from, count: this.pool.leaves.length, root: (await this.pool.head()).root, notes: notes.map((n) => ({ ...n, sealed: hex(n.sealed) })) };
      },
      account: () => ({ smartAccount: this.account, passkeys: [{ credentialId: this.passkey.credentialId, role: "OWNER", kind: "EMULATOR", active: true }], deployment: null }),
      myPrivateReceivingKey: () => ({ key: null }),
      putPrivateReceivingKey: ({ body }) => ({ account: this.account, ...body }),
      contactPrivateReceivingKey: async () => this.friendsKey(),
      privateNotice: () => ({ ok: true }),
      privateAddressPrepare: ({ body }) => this.accountChange("open", body.publicKey),
      privateAddress: ({ body }) => {
        this.balances.set(body.publicKey, this.balances.get(body.publicKey) ?? 0n);
        return { state: "CONFIRMED", txHash: "ee".repeat(32) };
      },
      privateAddressClosePrepare: ({ body }) => this.accountChange("close", body.publicKey),
      privateAddressClose: ({ body }) => {
        if (this.balances.get(body.publicKey) !== 0n) throw new ApiFailure("PAYMENT_REFUSED", 409);
        this.balances.delete(body.publicKey);
        return { state: "CONFIRMED", txHash: "ef".repeat(32) };
      },
      privateAddressCallPrepare: ({ body }) => ({ entry: callEntry(body.publicKey, body.call), latestLedger: this.ledger, relayer: RELAYER }),
      privateAddressCall: ({ body }) => effect(body.entry, async () => {
        const { publicKey, call } = body;
        const signed = xdr.SorobanAuthorizationEntry.fromXdr(body.entry, "base64");
        const map = (signed.credentials as any).addressV2.signature.vec[0].map;
        if (!Buffer.from(map[0].val.bytes.toBytes()).equals(Buffer.from(Keypair.fromPublicKey(publicKey).rawPublicKey()))
          || signed.rootInvocation.toXdr("base64") !== xdr.SorobanAuthorizationEntry.fromXdr(callEntry(publicKey, call), "base64").rootInvocation.toXdr("base64")) {
          throw new Error("not that call by that key");
        }
        const held = this.balances.get(publicKey)!;
        const lent = this.lent.get(publicKey) ?? 0n;
        if (call.kind === "PAY_IN") {
          await this.pool.payIn(1, BigInt(call.amountAtoms), call.oc, unhex(call.sealed));
          this.balances.set(publicKey, held - BigInt(call.amountAtoms));
        } else if (call.kind === "LEND") {
          this.balances.set(publicKey, held - BigInt(call.amountAtoms));
          this.lent.set(publicKey, lent + BigInt(call.amountAtoms));
        } else {
          this.balances.set(publicKey, held + lent);
          this.lent.set(publicKey, 0n);
        }
      }),
      privatePayIn: ({ body }) => {
        payIn = { asset: body.asset, amount: BigInt(body.amountAtoms), oc: body.oc, sealed: body.sealed };
        const unsignedEntry = payInEntry(this.account, payIn);
        return (async () => ({
          operationId: "33333333-3333-4333-8333-333333333333", contract: POOL, token: ASSETS[body.asset - 1]!.contract, amountAtoms: body.amountAtoms,
          signingPayload: toBase64Url(await authDigest(decodeEntry(unsignedEntry), [0, 0])), expiresAt: new Date(this.clock + 300_000).toISOString(),
          credentialId: this.passkey.credentialId, rpId: HOST, allowCredentials: [],
          authorization: { unsignedEntry, networkPassphrase: PASSPHRASE, contextRuleIds: [0, 0] },
        }))();
      },
      submitPrivatePayIn: async ({ body }) => {
        if (!payIn) throw new ApiFailure("RESOURCE_NOT_FOUND", 404);
        const found = payIn;
        payIn = null;
        await this.pool.payIn(found.asset, found.amount, found.oc, unhex(found.sealed));
        return { operationId: body.operationId, transaction: { finality: "CONFIRMED", state: "CONFIRMED", txHash: "ab".repeat(32), ledger: null } };
      },
      privateRelay: ({ body }) => effect(JSON.stringify(body), async () => {
        if (body.kind === "TRANSACT") {
          await this.pool.transact(spend(body.spend));
          const out = BigInt(`0x${body.spend.inputs[5]}`);
          if (out > 0n) this.balances.set(body.spend.side.recipient, (this.balances.get(body.spend.side.recipient) ?? 0n) + out);
        } else {
          const e = body.exit;
          await this.pool.openExit({ ...e, amount: BigInt(e.amount), exitPk: unhex(e.exitPk), signature: unhex(e.signature) });
        }
      }),
      privateSwapQuote: async ({ body }) => {
        const price = body.giveAsset === 1 ? BigInt(body.giveAtoms) / 10n : BigInt(body.giveAtoms) * 10n;
        const owner = await this.trader.key();
        const rho = "0".repeat(63) + "5";
        const oc = await this.pool.prover.oc(owner.owner, rho);
        const me = body.oc;
        quote = { ...body, get: price, rho };
        return {
          quoteId: "44444444-4444-4444-8444-444444444444", giveAtoms: body.giveAtoms, getAtoms: price.toString(), trader: { owner: owner.owner, viewPublic: hex(owner.viewPublic), rho, oc },
          makeLeaf: await this.pool.prover.leaf(body.giveAsset, body.giveAtoms, oc), requireLeaf: await this.pool.prover.leaf(body.getAsset, price.toString(), me),
          deadline: this.pool.time + 120,
        };
      },
      privateSwap: ({ body }) => effect(JSON.stringify(body), async () => this.pool.swap(spend(body.spend), await this.traderHalf(quote, body.spend))),
    };
  }

  /** The trader's half, proved as the server's trader proves it: from the asker's owner commitment and sealed note alone. */
  async traderHalf(quote: any, asked: any) {
    const { pool, trader } = this;
    const prover = pool.prover;
    await trader.sync();
    const note = trader.state.notes.find((n) => n.asset === quote.getAsset && !n.spent)!;
    const secrets = trader.wallet.secrets;
    const me = await prover.derive(secrets.forProver());
    const key = await trader.key();
    const paymentId = crypto.getRandomValues(new Uint8Array(16));
    const rho = secrets.noteRandom(paymentId, 1);
    const change = note.amount - quote.get;
    const changeOc = await prover.oc(me.owner, rho);
    const changeSealed = sealNote({ kind: 3, asset: quote.getAsset, amount: change, rho, sender: me.owner, paymentId, memo: new Uint8Array(0) }, key.viewPublic);
    const side = {
      recipient: null, relayer: null, fee: 0n, deadline: asked.side.deadline, sealed: [unhex(quote.sealed), changeSealed] as [Uint8Array, Uint8Array],
      requireLeaf: await prover.leaf(quote.giveAsset, quote.giveAtoms, await prover.oc(me.owner, quote.rho)),
    };
    const state = trader.state;
    const proved = await prover.spend({
      ...secrets.forProver(), asset: quote.getAsset, root: state.root, ext: extOf(PASSPHRASE, POOL, side), pubOut: "0", pubAsset: 0,
      inputs: [{ amount: note.amount.toString(), rho: note.rho, position: note.position, path: await prover.path(state.leaves, note.position) }, null],
      outputs: [{ amount: quote.get.toString(), oc: quote.oc }, { amount: change.toString(), oc: changeOc }],
    });
    return { proof: proved.proof, inputs: proved.inputs, side };
  }

  /** The transaction that would open or close an address, as the server builds it. */
  accountChange(change: "open" | "close", publicKey: string) {
    const sequence = 100n, maxTime = this.pool.time + 120;
    const builder = new TransactionBuilder(new Account(RELAYER, (sequence - 1n).toString()), { fee: "10000", networkPassphrase: PASSPHRASE, timebounds: { minTime: maxTime - 120, maxTime } });
    for (const op of accountOperations(change, { account: publicKey, trustlines: [] }, RELAYER)) builder.addOperation(op);
    const tx = builder.build();
    return { transaction: tx.toXdr(), txHash: Buffer.from(tx.hash()).toString("hex"), relayer: RELAYER, sequence: sequence.toString(), maxTime };
  }

  async friendsKey(signer = this.friendKey) {
    const { receivingKeyMessage } = await import("../../../../packages/private-wallet/src/receiving.ts");
    const key = await this.friend.key();
    const challenge = sha256(receivingKeyMessage(PASSPHRASE, this.friendAccount, key));
    return { account: this.friendAccount, owner: key.owner, viewPublic: hex(key.viewPublic), proof: { kind: "PASSKEY", ...signer.sign(challenge) } };
  }

  readonly api: Api = (async (name: string, options: any = {}) => {
    this.calls.push(name);
    const handler = this.handlers[name];
    if (!handler) throw new ApiFailure("ROUTE_NOT_FOUND", 404);
    const answer = structuredClone(await handler(options));
    const meddle = this.meddle.get(name);
    return meddle ? meddle(answer, options) : answer;
  }) as Api;

  readonly chain: Chain = {
    pool: () => ({
      head: () => this.pool.head(), isSpent: (nf) => this.pool.isSpent(nf), notes: (from) => this.pool.notes(from),
      knownRoot: async () => true, total: async () => 0n, config: async () => { throw new Error("unused"); },
    }),
    ledger: async () => this.ledger,
    time: async () => this.pool.time,
    checkPool: async () => {},
    checkGroup: async () => {},
    account: async (address) => ({ exists: this.balances.has(address), xlmAtoms: this.balances.get(address) ?? 0n, masterWeight: 1, mediumThreshold: 0 }),
    accountRules: async (account) => this.rules.get(account) ?? [],
    checkLending: async () => {},
    lending: async (address) => {
      const supplyTokens = this.lent.get(address) ?? 0n;
      return { supplyTokens, worth: supplyTokens };
    },
  };

  readonly signer: Signer = {
    passkey: async (digest) => {
      if (this.cancelSigning) throw Object.assign(new Error("no"), { name: "NotAllowedError" });
      this.signs++;
      return this.passkey.sign(digest);
    },
    confirm: async () => {},
    wallet: async () => { throw new Error("unused"); },
  };

  client(userId = ME) {
    return createPrivateClient({
      userId, api: this.api, chain: this.chain, prover: this.pool.prover, verifyingKey: async () => this.verifyingKey, store: this.store,
      signer: this.signer, host: HOST, origin: ORIGIN, now: () => this.clock, noteLagMs: 0,
    });
  }

  /** A client with its wallet on. */
  async ready() {
    const client = this.client();
    await client.init();
    client.newCode();
    await client.keepCode();
    await client.sync();
    return client;
  }
  async funded(amount = 100_0000000n) {
    const client = await this.ready();
    await client.putIn({ asset: 1, amount });
    await client.signPutIn();
    return client;
  }
  /** The count of one route's calls. */
  count(name: string) { return this.calls.filter((c) => c === name).length; }
}

