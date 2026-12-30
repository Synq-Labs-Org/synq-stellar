/**
 * Leaving without Sync: scripts/try/exit-own-fee-payer.ts against a LOCAL_UNIT node that checks the passkey signature the
 * way the ledger's account does (P-256 over the digest of this exact call, not expired) but runs no contract code, and
 * EMULATOR passkeys. Nothing here is testnet evidence. What the vault itself refuses is in contracts/tests (asset_exits.rs).
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createChainClient, type RpcPort } from "../../packages/chain-stellar/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../packages/domain/src/index.ts";
import { authDigest, keyData, TESTNET_SMART_ACCOUNT, verifyRegistration, withSignature } from "../../packages/identity/src/index.ts";
import { SoftwareAuthenticator } from "../../packages/identity/test/software-authenticator.ts";
import { Account, Address, Asset, Keypair, nativeToScVal, scValToNative, SorobanDataBuilder, StrKey, Transaction, xdr } from "../../packages/identity/test/sdk.ts";
import { GROUP_WASM_PINS } from "../../packages/ledger/src/groups.ts";
import { TESTNET_ASSET_GROUPS } from "../../packages/schemas/src/testnet.ts";
import { REVIEWED_COINS } from "../../packages/schemas/src/coins.ts";
import { fileRecord, freeOutput, NO_MINIMUM_FLAG, prepareExit, submitExit, type PreparedExit, type PrepareInput } from "../../scripts/try/exit-own-fee-payer.ts";

const ORIGIN = "http://localhost:8000";
const contractId = (name: string) => StrKey.encodeContract(createHash("sha256").update(name).digest());
const VAULT = contractId("vault");
const NATIVE = Asset.native().contractId(TESTNET_PASSPHRASE);
const EURC = REVIEWED_COINS.EURC.contract!;
const UNIT = 10_000_000n;

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k]! })));

const sleeper = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: Address.fromString(VAULT).toScAddress(), key: xdr.ScVal.scvU32(1), durability: xdr.ContractDataDurability.persistent }));

/** The entry a recording simulation asks for: the address named first, with nothing under the call. */
const entryFor = (call: xdr.InvokeContractArgs) => new xdr.SorobanAuthorizationEntry({
  credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(new xdr.SorobanAddressCredentials({
    address: Address.fromString(String(scValToNative(call.args[0]!))).toScAddress(), nonce: 7n, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
  })),
  rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call), subInvocations: [] }),
});

class Node {
  euros = 5n * UNIT;
  code = TESTNET_ASSET_GROUPS.vaultWasmHash;
  ledger = 1000;
  time = Math.floor(Date.now() / 1000);
  /** What one share pays now: [USDC, XLM] atoms. */
  rate: [bigint, bigint] = [2n, 3n];
  payer = 100n * UNIT;
  send: "ACCEPT" | "LOSE_RESPONSE" | "DROP" = "ACCEPT";
  /** An archived entry of the vault: LISTED is restored by the call itself, PREAMBLE needs a restore first. */
  asleep: "NO" | "LISTED" | "PREAMBLE" = "NO";
  readonly operations: string[] = [];
  readonly holders = new Map<string, { shares: bigint; locked: bigint }>();
  readonly requests = new Map<string, { member: string; shares: bigint; deadline: bigint }>();
  readonly rules = new Map<string, { id: number; name: string; keyData: Buffer }[]>();
  readonly sent: string[] = [];
  readonly included = new Map<string, Transaction>();

  client() {
    return createChainClient({ rpcUrl: "https://fixture.invalid", server: this.port() });
  }

  /** The value of one vault call, or a contract error number. */
  private vault(fn: string, args: xdr.ScVal[]): xdr.ScVal | number {
    const native = args.map((a) => scValToNative(a) as unknown);
    const held = this.holders.get(String(native[0])) ?? { shares: 0n, locked: 0n };
    const pays = (shares: bigint) => this.rate.map((r) => r * shares);
    const base = this.code === GROUP_WASM_PINS.vault;
    switch (fn) {
      case "shares": return i128(held.shares);
      case "locked": return i128(held.locked);
      case "config": return struct({ asset: Address.fromString(NATIVE).toScVal() });
      case "preview_redeem": return xdr.ScVal.scvVec(pays(native[0] as bigint).map(i128));
      case "valuation": return struct({ idle: i128(1000n), nav: i128(3000n), total_shares: i128(1000n) });
      case "request": {
        const found = this.requests.get(Buffer.from(native[1] as Uint8Array).toString("hex"));
        return found?.member === native[0] ? struct({ shares: i128(found!.shares), deadline: nativeToScVal(found!.deadline, { type: "u64" }) }) : xdr.ScVal.scvVoid();
      }
      case "redeem_in_kind": {
        const shares = native[1] as bigint;
        if (shares > held.shares - held.locked) return 827;
        const out = pays(shares);
        if (base) return out[0]! < (native[2] as bigint) ? 829 : struct({ base: i128(out[0]!), receipts: xdr.ScVal.scvVec([]) });
        return out[0]! < (native[2] as bigint) || out[1]! < (native[3] as bigint) ? 829 : xdr.ScVal.scvVec(out.map(i128));
      }
      case "request_redeem": return (native[1] as bigint) > held.shares - held.locked ? 827 : xdr.ScVal.scvVoid();
      case "cancel_redeem": case "cancel_intent": return xdr.ScVal.scvVoid();
      default: throw new Error(`FIXTURE: the vault was asked for ${fn}`);
    }
  }

  /** As the account does: the entry must be for this call, unexpired, and signed by a passkey that holds the rule it names. */
  private authorized(entry: xdr.SorobanAuthorizationEntry, call: xdr.InvokeContractArgs): boolean {
    const credentials = entry.credentials;
    if (credentials.type !== "sorobanCredentialsAddressV2") return false;
    const { signatureExpirationLedger, signature, address } = credentials.addressV2;
    const asked = entry.rootInvocation.function;
    if (signatureExpirationLedger < this.ledger || asked.type !== "sorobanAuthorizedFunctionTypeContractFn") return false;
    if (asked.contractFn.toXdr("base64") !== call.toXdr("base64")) return false;
    const payload = scValToNative(signature) as { context_rule_ids: number[] };
    const signers = (signature as Extract<xdr.ScVal, { type: "scvMap" }>).map!.find((e) => scValToNative(e.key) === "signers")!.val;
    const [signer] = (signers as Extract<xdr.ScVal, { type: "scvMap" }>).map!;
    const key = Buffer.from((scValToNative(signer!.key) as unknown[])[2] as Uint8Array);
    const rule = this.rules.get(Address.fromScAddress(address).toString())?.find((r) => r.id === payload.context_rule_ids[0]);
    if (!rule?.keyData.equals(key)) return false;
    const proof = scValToNative(xdr.ScVal.fromXdr(Buffer.from(scValToNative(signer!.val) as Uint8Array))) as { authenticator_data: Uint8Array; client_data: Uint8Array; signature: Uint8Array };
    const digest = authDigest(withSignature(entry, signatureExpirationLedger, xdr.ScVal.scvVoid()), payload.context_rule_ids, TESTNET_PASSPHRASE);
    if ((JSON.parse(Buffer.from(proof.client_data).toString()) as { challenge: string }).challenge !== digest.toString("base64url")) return false;
    const publicKey = createPublicKey({ key: { kty: "EC", crv: "P-256", x: key.subarray(1, 33).toString("base64url"), y: key.subarray(33, 65).toString("base64url") }, format: "jwk" });
    return verify("sha256", Buffer.concat([Buffer.from(proof.authenticator_data), createHash("sha256").update(proof.client_data).digest()]),
      { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(proof.signature));
  }

  private port(): RpcPort {
    const reply = (retval: xdr.ScVal, auth: xdr.SorobanAuthorizationEntry[] = []) => ({
      _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], minResourceFee: "5000",
      transactionData: new SorobanDataBuilder().setResourceFee(5000n), result: { auth, retval },
    });
    const failed = (error: string) => ({ _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], error });
    return {
      getNetwork: async () => ({ passphrase: TESTNET_PASSPHRASE }),
      getAccount: async (id: string) => new Account(id, String(this.included.size + 1)),
      getLatestLedger: async () => ({ id: "FIXTURE", sequence: this.ledger, closeTime: String(this.time) }),
      getLedgerEntries: async (key: xdr.LedgerKey) => {
        // The network's limits are not this fixture's: a restore is then one batch.
        if (key.type === "configSetting") throw new Error("FIXTURE: no settings");
        const asked = Address.fromScAddress((key as Extract<xdr.LedgerKey, { type: "contractData" }>).contractData.contract).toString();
        if (asked !== VAULT) throw new Error(`FIXTURE: the ledger entry of ${asked} was read`);
        const instance = { executable: { type: "contractExecutableWasm", wasmHash: { toXdr: () => Buffer.from(this.code, "hex") } }, storage: null };
        return { latestLedger: this.ledger, entries: [{ val: { toXdr: () => Buffer.alloc(100), type: "contractData", contractData: { val: { type: "scvContractInstance", instance } } } }] };
      },
      simulateTransaction: async (tx: Transaction, _r: unknown, mode?: string) => {
        if (tx.operations[0]!.type === "restoreFootprint") return reply(xdr.ScVal.scvVoid());
        const operation = tx.operations[0] as unknown as { func: Extract<xdr.HostFunction, { type: "hostFunctionTypeInvokeContract" }>; auth?: xdr.SorobanAuthorizationEntry[] };
        const call = operation.func.invokeContract;
        const contract = Address.fromScAddress(call.contractAddress).toString();
        const fn = call.functionName.toString();
        if (contract === EURC && fn === "balance") return reply(i128(this.euros));
        if (contract === EURC && fn === "transfer") {
          if (mode === "enforce") return operation.auth?.[0] && this.authorized(operation.auth[0], call) ? reply(xdr.ScVal.scvVoid(), operation.auth) : failed("HostError: Error(Auth, InvalidAction)");
          return reply(xdr.ScVal.scvVoid(), mode === "record" ? [entryFor(call)] : []);
        }
        if (contract === NATIVE) return this.payer < 0n ? failed("FIXTURE account entry is missing") : reply(i128(this.payer));
        const rules = this.rules.get(contract);
        if (fn === "get_context_rules_count") return reply(xdr.ScVal.scvU32(rules?.length ?? 0));
        if (fn === "get_context_rule") {
          const rule = rules?.find((r) => r.id === Number(scValToNative(call.args[0]!)));
          if (!rule) return failed("FIXTURE no rule");
          return reply(struct({
            id: xdr.ScVal.scvU32(rule.id), name: xdr.ScVal.scvString(rule.name), context_type: xdr.ScVal.scvVec([sym("Default")]), policies: xdr.ScVal.scvVec([]), valid_until: xdr.ScVal.scvVoid(),
            signers: xdr.ScVal.scvVec([xdr.ScVal.scvVec([sym("External"), Address.fromString(TESTNET_SMART_ACCOUNT.webauthnVerifier).toScVal(), xdr.ScVal.scvBytes(rule.keyData)])]),
          }));
        }
        // A group's mandate and authority are never asked: paused, expired or revoked, leaving reads nothing of them.
        if (contract !== VAULT) throw new Error(`FIXTURE: ${contract} was asked for ${fn}`);
        const value = this.vault(fn, call.args);
        if (typeof value === "number") return failed(`HostError: Error(Contract, #${value})`);
        if (mode === "enforce") {
          if (!operation.auth?.[0] || !this.authorized(operation.auth[0], call)) return failed("HostError: Error(Auth, InvalidAction)");
          return this.asleep === "PREAMBLE" ? { ...reply(value, operation.auth), restorePreamble: { minResourceFee: "1", transactionData: new SorobanDataBuilder().setReadWrite([sleeper]) } } : reply(value, operation.auth);
        }
        if (mode !== "record") return reply(value);
        return reply(value, [entryFor(call)]);
      },
      sendTransaction: async (tx: Transaction) => {
        const hash = Buffer.from(tx.hash()).toString("hex");
        this.sent.push(hash);
        if (this.send === "DROP") throw new Error("FIXTURE connection reset");
        this.included.set(hash, tx);
        this.operations.push(tx.operations[0]!.type);
        if (tx.operations[0]!.type === "restoreFootprint") this.asleep = "NO";
        if (this.send === "LOSE_RESPONSE") throw new Error("FIXTURE response lost");
        return { status: "PENDING", hash };
      },
      getTransaction: async (hash: string) => ({
        status: this.included.has(hash) ? "SUCCESS" : "NOT_FOUND", latestLedger: this.ledger,
        latestLedgerCloseTime: String(this.time), oldestLedger: 1, oldestLedgerCloseTime: String(1_700_000_000),
      }),
    } as unknown as RpcPort;
  }
}

async function member(node: Node, n: string, shares: bigint, locked = 0n) {
  const device = new SoftwareAuthenticator(ORIGIN, "localhost");
  const attestation = device.register({ challenge: "c" });
  const key = await verifyRegistration(attestation, "c", { rpId: "localhost", rpName: "Sync", origins: [ORIGIN] }, true);
  const account = contractId(n);
  // The name the account factory gives a first passkey on testnet.
  node.rules.set(account, [{ id: 0, name: "multisig", keyData: keyData({ credentialId: key.credentialId, publicKey: key.publicKey }) }]);
  node.holders.set(account, { shares, locked });
  return { account, device, sign: (p: PreparedExit) => device.get(p.credentialId, p.challenge) };
}

const payer = Keypair.random();
let node: Node;
let ada: Awaited<ReturnType<typeof member>>;
let bea: Awaited<ReturnType<typeof member>>;
beforeEach(async () => {
  node = new Node();
  ada = await member(node, "ada", 1000n * UNIT);
  bea = await member(node, "bea", 500n * UNIT);
});

const prepare = (fn: string, values: string[], more: Partial<PrepareInput> = {}) =>
  prepareExit(node.client(), { account: ada.account, vault: VAULT, fn, values, feePayer: payer.publicKey(), ...more });
const submit = (p: PreparedExit, assertion = ada.sign(p), record?: ReturnType<typeof fileRecord>) =>
  submitExit(node.client(), p, assertion, payer, ORIGIN, { intervalMs: 0, ...(record ? { record } : {}) });
const argsOf = (p: PreparedExit) => p.args.map((a) => scValToNative(xdr.ScVal.fromXdr(a, "base64")) as unknown);

const folder = mkdtempSync(join(tmpdir(), "own-exit-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
let files = 0;
const file = () => join(folder, `exit-${files++}.json`);

describe("sending euros from the account without Sync", () => {
  const to = Keypair.random().publicKey();

  it("is exactly one transfer of the reviewed euro contract, signed by the account's passkey and sent once", async () => {
    const p = await prepare("send_eurc", [to, "all"], { vault: "" });
    expect(p).toMatchObject({ kind: "EURC", fn: "transfer", contract: EURC });
    expect(argsOf(p)).toEqual([ada.account, to, 5n * UNIT]);
    expect(p.shown.join("\n")).toContain("5.0000000 EURC");
    expect(await submit(p)).toMatchObject({ status: "SUCCESS" });
    expect(node.sent).toHaveLength(1);
  });

  it("refuses more than is held, another passkey and a file edited to another destination or contract", async () => {
    await expect(prepare("send_eurc", [to, String(6n * UNIT)], { vault: "" })).rejects.toThrow("the account holds");
    await expect(prepare("send_eurc", [ada.account, "1"], { vault: "" })).rejects.toThrow("the account itself");
    const p = await prepare("send_eurc", [to, "1"], { vault: "" });
    await expect(submit(p, bea.sign({ ...p, credentialId: [...(bea.device as unknown as { keys: Map<string, unknown> }).keys.keys()][0]! }))).rejects.toThrow("not a signature");
    const elsewhere = [p.args[0]!, Address.fromString(bea.account).toScVal().toXdr("base64"), p.args[2]!];
    await expect(submit({ ...p, args: elsewhere })).rejects.toThrow("does not match");
    await expect(submit({ ...p, contract: NATIVE })).rejects.toThrow("does not match");
    await expect(submit({ ...p, kind: "COIN" })).rejects.toThrow("does not match");
    expect(node.sent).toHaveLength(0);
  });
});

describe("which vault it is", () => {
  it("is read from the code on the ledger, and other code is refused before anything is prepared", async () => {
    node.code = "ab".repeat(32);
    await expect(prepare("redeem_in_kind", ["all"])).rejects.toThrow("not a vault this script knows");
  });

  it("is refused at sending too, when the code is no longer what was prepared for", async () => {
    const p = await prepare("redeem_in_kind", ["all"]);
    node.code = GROUP_WASM_PINS.vault;
    await expect(submit(p)).rejects.toThrow("does not run the code");
    expect(node.sent).toEqual([]);
  });

  it("gives the older vault its own arguments", async () => {
    node.code = GROUP_WASM_PINS.vault;
    const p = await prepare("redeem_in_kind", ["100"]);
    expect([p.kind, argsOf(p)]).toEqual(["BASE", [ada.account, 100n, 199n, [], []]]);
    expect((await submit(p)).status).toBe("SUCCESS");
    const queued = await prepare("request_redeem", ["100"]);
    expect(argsOf(queued)).toEqual([ada.account, 100n, 298n, BigInt(node.time) + 7n * 86_400n]);
  });
});

describe("what the person is shown, and the least they accept", () => {
  it("names the vault, the shares, the least of each coin and who pays, and signs those least amounts", async () => {
    const p = await prepare("redeem_in_kind", ["all"]);
    const shares = 1000n * UNIT;
    expect(argsOf(p).slice(0, 5)).toEqual([ada.account, shares, shares * 2n * 995n / 1000n, shares * 3n * 995n / 1000n, []]);
    const text = p.shown.join("\n");
    for (const part of [VAULT, `${shares} of ${shares} held`, "1990.0000000 USDC", "2985.0000000 XLM", "margin 50 basis points", payer.publicKey(), "rule 0 (multisig)"]) expect(text).toContain(part);
    expect(node.sent).toEqual([]);
  });

  it("is never zero unless the person says so in words", async () => {
    await expect(prepare("redeem_in_kind", ["1"], { marginBps: 1000 })).resolves.toBeDefined();
    node.rate = [1n, 0n];
    await expect(prepare("redeem_in_kind", ["1"])).rejects.toThrow(NO_MINIMUM_FLAG);
    const p = await prepare("redeem_in_kind", ["1"], { noMinimum: true });
    expect(p.shown.join("\n")).toContain("you accept any amount, even zero");
    expect(argsOf(p).slice(2, 4)).toEqual([0n, 0n]);
  });

  it("is zero for a coin the vault pays none of, and says that", async () => {
    node.rate = [2n, 0n];
    const p = await prepare("redeem_in_kind", ["all"]);
    expect(argsOf(p)[3]).toBe(0n);
    expect(p.shown.join("\n")).toContain("no XLM: the vault pays none for this call");
  });

  it("refuses before sending when the vault would now pay under the least", async () => {
    const p = await prepare("redeem_in_kind", ["all"]);
    node.rate = [1n, 3n];
    await expect(submit(p)).rejects.toThrow("refused before sending");
    expect(node.sent).toEqual([]);
  });

  it("passes on the parts a member gives up, and says they are lost to them", async () => {
    const pool = contractId("pool");
    const p = await prepare("redeem_in_kind", ["all"], { giveUp: [`pool:${pool}:XLM`, "cash:USDC"] });
    expect(argsOf(p)[4]).toEqual([["Pool", pool, 1], ["Free", 0]]);
    expect(p.shown.join("\n")).toMatch(/GIVES UP: +for good/);
    await expect(prepare("request_redeem", ["1"], { giveUp: ["cash:USDC"] })).rejects.toThrow("only for redeem_in_kind");
  });
});

describe("shares", () => {
  it("held by a withdrawal request cannot leave twice", async () => {
    node.holders.set(ada.account, { shares: 1000n, locked: 400n });
    await expect(prepare("redeem_in_kind", ["601"])).rejects.toThrow("400 are held by withdrawal requests");
    expect(argsOf(await prepare("redeem_in_kind", ["all"]))[1]).toBe(600n);
    node.holders.set(ada.account, { shares: 1000n, locked: 1000n });
    await expect(prepare("request_redeem", ["all"])).rejects.toThrow("cannot leave with 0 shares");
  });

  it("of the last member leave in one call", async () => {
    node.holders.delete(bea.account);
    const p = await prepare("redeem_in_kind", ["all"]);
    expect((await submit(p)).status).toBe("SUCCESS");
  });
});

describe("the queue", () => {
  it("asks with the coin vault's arguments, its request id being the operation's", async () => {
    const p = await prepare("request_redeem", ["100"]);
    const [who, shares, usdc, xlm, deadline, id] = argsOf(p);
    expect([who, shares, usdc, xlm, deadline]).toEqual([ada.account, 100n, 199n, 298n, BigInt(node.time) + 7n * 86_400n]);
    expect(p.shown.join("\n")).toContain(`request id: ${Buffer.from(id as Uint8Array).toString("hex")}`);
    expect((await submit(p)).status).toBe("SUCCESS");
  });

  it("cancels with the caller, the member and the id; an expired or unknown request is not signed for", async () => {
    const id = "cd".repeat(32);
    await expect(prepare("cancel_redeem", [id])).rejects.toThrow("no open request");
    node.requests.set(id, { member: ada.account, shares: 5n, deadline: BigInt(node.time) + 60n });
    const p = await prepare("cancel_redeem", [id]);
    expect(argsOf(p).slice(0, 2)).toEqual([ada.account, ada.account]);
    expect((await submit(p)).status).toBe("SUCCESS");
    node.time += 120;
    await expect(prepare("cancel_redeem", [id])).rejects.toThrow("anyone may cancel it with no passkey");
  });
});

describe("a signature that is not this member's, not this call's, or too late", () => {
  it("is refused when another account's passkey made it", async () => {
    const p = await prepare("redeem_in_kind", ["all"]);
    const other = bea.device.get(node.rules.get(bea.account)![0]!.keyData.subarray(65).toString("base64url"), p.challenge);
    await expect(submit(p, other)).rejects.toThrow("not a signature of this call");
    // The same, claiming to be the right passkey.
    await expect(submit(p, { ...other, credentialId: p.credentialId })).rejects.toThrow("not a signature of this call");
    expect(node.sent).toEqual([]);
  });

  it("is refused once its time has passed", async () => {
    const p = await prepare("redeem_in_kind", ["all"]);
    const assertion = ada.sign(p);
    node.ledger = p.signatureExpirationLedger;
    await expect(submit(p, assertion)).rejects.toThrow("has passed");
    expect(node.sent).toEqual([]);
  });

  it("is refused when the call was changed after signing, however the file was edited", async () => {
    const p = await prepare("redeem_in_kind", ["all"]);
    const assertion = ada.sign(p);
    const args = [...p.args.slice(0, 2), i128(0n).toXdr("base64"), ...p.args.slice(3)];
    await expect(submit({ ...p, args }, assertion)).rejects.toThrow("the call was changed");
    // The entry edited to match: the challenge no longer does.
    const entry = xdr.SorobanAuthorizationEntry.fromXdr(p.unsignedEntry, "base64");
    const root = entry.rootInvocation.function as Extract<xdr.SorobanAuthorizedFunction, { type: "sorobanAuthorizedFunctionTypeContractFn" }>;
    const edited = new xdr.SorobanAuthorizationEntry({
      credentials: entry.credentials,
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
          contractAddress: root.contractFn.contractAddress, functionName: root.contractFn.functionName, args: args.map((a) => xdr.ScVal.fromXdr(a, "base64")),
        })),
        subInvocations: [],
      }),
    }).toXdr("base64");
    await expect(submit({ ...p, args, unsignedEntry: edited }, assertion)).rejects.toThrow("the call was changed");
    // And the challenge edited too: the passkey signed another one.
    const unsigned = xdr.SorobanAuthorizationEntry.fromXdr(edited, "base64");
    const challenge = authDigest(unsigned, [0], TESTNET_PASSPHRASE).toString("base64url");
    await expect(submit({ ...p, args, unsignedEntry: edited, challenge }, assertion)).rejects.toThrow("not a signature of this call");
    expect(node.sent).toEqual([]);
  });

  it("is refused when the account no longer holds that passkey", async () => {
    const p = await prepare("redeem_in_kind", ["all"]);
    node.rules.set(ada.account, node.rules.get(bea.account)!);
    await expect(submit(p)).rejects.toThrow("no longer has that passkey rule");
    expect(node.sent).toEqual([]);
  });
});

describe("the account that pays", () => {
  it("must exist and hold more than it has to keep, said before anything is signed", async () => {
    node.payer = -1n;
    await expect(prepare("redeem_in_kind", ["all"])).rejects.toThrow("could not be found");
    node.payer = UNIT;
    await expect(prepare("redeem_in_kind", ["all"])).rejects.toThrow("cannot pay a fee");
  });

  it("sends nothing when the money has gone since", async () => {
    const p = await prepare("redeem_in_kind", ["all"]);
    node.payer = UNIT;
    await expect(submit(p)).rejects.toThrow("Nothing was sent");
    expect(node.sent).toEqual([]);
  });
});

describe("an answer that is lost", () => {
  it("is found by the hash, and the same file is never sent twice", async () => {
    node.send = "LOSE_RESPONSE";
    const path = file();
    const p = await prepare("redeem_in_kind", ["1"]);
    const record = fileRecord(path);
    const first = await submit(p, ada.sign(p), record);
    expect(first.status).toBe("SUCCESS");
    expect(await submit(p, ada.sign(p), record)).toEqual(first);
    expect(node.sent).toHaveLength(1);
  });

  it("stays unknown while the transaction can still happen, then is said never to have happened", async () => {
    node.send = "DROP";
    const path = file();
    const p = await prepare("redeem_in_kind", ["1"]);
    const record = fileRecord(path);
    expect((await submit(p, ada.sign(p), record)).status).toBe("UNKNOWN");
    expect(() => freeOutput(path)).toThrow("no answer yet");
    expect((await submit(p, ada.sign(p), record)).status).toBe("UNKNOWN");
    expect(() => record.begin(record.read()!)).toThrow();
    node.time += 10_000;
    expect((await submit(p, ada.sign(p), record)).status).toBe("NEVER_INCLUDED");
    expect(node.sent).toHaveLength(1);
    freeOutput(path);
    expect(record.read()).toBeNull();
  });
});

describe("an archived entry", () => {
  it("is restored first by the fee payer when the call cannot restore it, with the one signature already given", async () => {
    const prepared = await prepare("redeem_in_kind", ["all"]);
    node.asleep = "PREAMBLE";
    await expect(submit(prepared)).resolves.toMatchObject({ status: "SUCCESS" });
    expect(node.operations).toEqual(["restoreFootprint", "invokeHostFunction"]);
  });

  it("does not stop the call being prepared", async () => {
    node.asleep = "PREAMBLE";
    await expect(prepare("redeem_in_kind", ["all"])).resolves.toMatchObject({ fn: "redeem_in_kind" });
    expect(node.sent).toEqual([]);
  });
});
