/**
 * TEST ONLY: LOCAL_UNIT. The identity-api LocalChain plus just enough asset mandate, authority and vault state for the
 * server's calls. It runs no contract code and verifies no signature: nothing here is evidence of how the contracts
 * behave. Function names and argument shapes are checked separately against packages/asset-groups/test/fixtures.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Address, Asset, Keypair, nativeToScVal, scValToNative, SorobanDataBuilder, Transaction, xdr } from "../../../packages/identity/test/sdk.ts";
import { createChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { PINNED_POOL_CODE, type ReviewedPool } from "../../../packages/asset-groups/src/index.ts";
import { CIRCLE_USDC, XLM } from "../../../plugins/blend/src/index.ts";
import { contractIdFor } from "../../../packages/sponsor/src/index.ts";
import { REVIEWED_COINS } from "../../../packages/schemas/src/coins.ts";
import { LocalChain } from "../../../tests/integration/identity-api/local-chain.ts";

export const PINS = { mandate: "a1".repeat(32), authority: "a2".repeat(32), vault: "a3".repeat(32) };

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k]! })));

/**
 * The contracts' own signatures, read from a build of them. Every argument the server sends is held to them, and every
 * answer of this fixture is built from them, so a shape the contracts do not have fails the test.
 */
type Role = "mandate" | "authority" | "vault";
interface Interface {
  functions: Record<string, [string, string][]>; returns: Record<string, string | null>; types: Record<string, [string, string][] | string[]>;
}
const BUILT = (JSON.parse(readFileSync(new URL("../../../packages/asset-groups/test/fixtures/interface.json", import.meta.url), "utf8")) as {
  contracts: Record<Role, Interface>;
}).contracts;

const inner = (type: string, of: string) => (type.startsWith(`${of}<`) ? type.slice(of.length + 1, -1) : null);
const fieldsOf = (role: Role, type: string) => BUILT[role].types[type] as [string, string][] | undefined;

/** Throws unless `v` is a value of `type`. */
export function check(role: Role, type: string, v: xdr.ScVal, at: string): void {
  const fail = () => { throw new Error(`FIXTURE ${role} ${at}: not a ${type} (${v.type})`); };
  const item = inner(type, "Vec");
  if (item) {
    if (v.type !== "scvVec") return fail();
    return v.vec!.forEach((x, i) => check(role, item, x, `${at}[${i}]`));
  }
  const plain: Record<string, string> = { Address: "scvAddress", U32: "scvU32", U64: "scvU64", I128: "scvI128", Bool: "scvBool" };
  if (plain[type]) return v.type === plain[type] ? undefined : fail();
  if (type.startsWith("BytesN")) return v.type === "scvBytes" && (scValToNative(v) as Uint8Array).length === 32 ? undefined : fail();
  const declared = fieldsOf(role, type);
  if (!declared) return fail();
  if (typeof declared[0] === "string") {
    const name = v.type === "scvVec" && v.vec![0]?.type === "scvSymbol" ? v.vec![0].sym.toString() : "";
    return (declared as unknown as string[]).includes(name) ? undefined : fail();
  }
  if (v.type !== "scvMap") return fail();
  const keys = v.map!.map((e) => (e.key as Extract<xdr.ScVal, { type: "scvSymbol" }>).sym.toString());
  if (keys.join() !== declared.map(([n]) => n).sort().join()) return fail();
  for (const [name, of] of declared) check(role, of, v.map![keys.indexOf(name)]!.val, `${at}.${name}`);
}

function checkArgs(role: Role, fn: string, args: readonly xdr.ScVal[]): void {
  const declared = BUILT[role].functions[fn];
  if (!declared || declared.length !== args.length) throw new Error(`FIXTURE ${role} has no ${fn} with ${args.length} arguments`);
  declared.forEach(([name, type], i) => check(role, type, args[i]!, `${fn}(${name})`));
}

/** A value of a declared type, built from plain values. An ScVal is taken as it is and checked. */
function build(role: Role, type: string, value: unknown): xdr.ScVal {
  if (value !== null && typeof value === "object" && "type" in value && String((value as { type: unknown }).type).startsWith("scv")) {
    check(role, type, value as xdr.ScVal, type);
    return value as xdr.ScVal;
  }
  const optional = inner(type, "Option");
  if (optional) return value === null ? xdr.ScVal.scvVoid() : build(role, optional, value);
  const item = inner(type, "Vec");
  if (item) return xdr.ScVal.scvVec((value as unknown[]).map((x) => build(role, item, x)));
  if (type.startsWith("(")) return xdr.ScVal.scvVec(type.slice(1, -1).split(",").map((t, i) => build(role, t, (value as unknown[])[i])));
  if (type === "Address") return Address.fromString(value as string).toScVal();
  if (type === "U32") return xdr.ScVal.scvU32(value as number);
  if (type === "U64") return nativeToScVal(value as bigint, { type: "u64" });
  if (type === "I128") return nativeToScVal(value as bigint, { type: "i128" });
  if (type === "Bool") return xdr.ScVal.scvBool(value as boolean);
  if (type.startsWith("BytesN")) return xdr.ScVal.scvBytes(Buffer.from(value as string, "hex"));
  const declared = fieldsOf(role, type) as [string, string][] | undefined;
  const given = value as Record<string, unknown>;
  if (!declared || Object.keys(given).sort().join() !== declared.map(([n]) => n).sort().join()) throw new Error(`FIXTURE ${role}: wrong fields for ${type}`);
  return struct(Object.fromEntries(declared.map(([name, of]) => [name, build(role, of, given[name])])));
}
const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
const u32 = (v: number) => xdr.ScVal.scvU32(v);
const u64 = (v: bigint) => nativeToScVal(v, { type: "u64" });
const addr = (a: string) => Address.fromString(a).toScVal();
const none = () => xdr.ScVal.scvVoid();
const hexOf = (v: xdr.ScVal) => Buffer.from(scValToNative(v) as Uint8Array).toString("hex");
const native = <T>(v: xdr.ScVal) => scValToNative(v) as T;

export interface Request { member: string; id: string; shares: bigint; minUsdc: bigint; minXlm: bigint; deadline: bigint; earmark: [bigint, bigint] }
export interface AssetVault {
  addresses: { mandate: string; authority: string; vault: string };
  /** As the vault and the mandate were constructed. */
  config: xdr.ScVal;
  mandateConfig: Record<string, xdr.ScVal>;
  usdc: string; xlm: string;
  version: number;
  proposal: { params: xdr.ScVal; hash: string; proposer: string } | null;
  approved: Set<string>;
  active: { params: xdr.ScVal; hash: string; epoch: number; paused: boolean; revoked: boolean; since: bigint } | null;
  free: [bigint, bigint];
  inPools: [bigint, bigint];
  pool: string | null;
  /** The vault does not answer what it has lent out. */
  poolsUnread?: boolean;
  shares: Map<string, bigint>;
  locked: Map<string, bigint>;
  requests: Map<string, Request>;
  opIds: Set<string>;
  /** A contract error the price functions answer with. */
  priceError: number | null;
  band: [bigint, bigint, bigint, bigint];
}

/** The reviewed list for a server whose pool is made up: that pool, for both coins, with the reviewed code. */
export const reviewedAs = (pool: string): ReviewedPool[] => [{ pool, name: "Fixture pool", coins: [CIRCLE_USDC, XLM], codeHash: PINNED_POOL_CODE }];

const accountKey = (address: string) => xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrPublicKey() }));
/** A classic account as far as the server reads one. */
const classicAccount = (flags: number) => ({ type: "account", account: { flags, seqNum: 1n, numSubEntries: 1, balance: 1_000_000_000n, ext: { type: "v0" }, thresholds: { value: [1, 0, 0, 0] } } });

export class AssetChain extends LocalChain {
  /** Classic ledger entries by key: the coins' issuers with their flags, and any account or trust line a test adds. */
  private readonly classic = new Map<string, unknown>([
    [accountKey(REVIEWED_COINS.USDC.issuer!).toXdr("base64"), classicAccount(2)],
    [accountKey(REVIEWED_COINS.EURC.issuer!).toXdr("base64"), classicAccount(0)],
  ]);
  setIssuerFlags(code: "USDC" | "EURC", flags: number) { this.classic.set(accountKey(REVIEWED_COINS[code].issuer!).toXdr("base64"), classicAccount(flags)); }
  /** A classic account, with an open EURC trust line where asked. */
  addClassic(address: string, line?: { limit: bigint }) {
    this.classic.set(accountKey(address).toXdr("base64"), classicAccount(0));
    if (!line) return;
    const key = xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({
      accountId: Keypair.fromPublicKey(address).xdrPublicKey(), asset: new Asset("EURC", REVIEWED_COINS.EURC.issuer!).toTrustLineXDRObject(),
    }));
    this.classic.set(key.toXdr("base64"), { type: "trustline", trustLine: { flags: 1, balance: 0n, limit: line.limit, ext: { type: "v0" } } });
  }
  readonly vaults = new Map<string, AssetVault>();
  private readonly pending: { id: string; role: "mandate" | "authority" | "vault"; args: readonly xdr.ScVal[] }[] = [];
  private readonly returns = new Map<string, xdr.ScVal>();
  /** Contracts that now run other code. */
  readonly upgraded = new Set<string>();
  /** What every submitted contract call was, with who had to authorize it. */
  readonly calls: { fn: string; contract: string; source: string; signers: string[] }[] = [];

  clock() { return BigInt(Math.floor(Date.now() / 1000) + this.offsetSeconds); }

  find(address: string): AssetVault | undefined {
    return [...this.vaults.values()].find((v) => Object.values(v.addresses).includes(address));
  }

  /** What each address holds of each token, moved with the vaults' holdings. */
  private readonly held = new Map<string, bigint>();
  balanceOf(token: string, holder: string): bigint {
    const vault = this.vaults.get(holder);
    if (vault) return token === vault.usdc ? vault.free[0] + vault.inPools[0] : vault.free[1] + vault.inPools[1];
    return this.held.get(`${token}:${holder}`) ?? 0n;
  }
  move(token: string, holder: string, atoms: bigint) { this.held.set(`${token}:${holder}`, this.balanceOf(token, holder) + atoms); }

  /** While set, this entry of a member's EURC is archived: reading or sending it asks for it to be restored first. */
  asleep: xdr.LedgerKey | null = null;

  /** Holders whose EURC its issuer has frozen. */
  readonly frozen = new Set<string>();

  /** Lending pools that exist, and the code each runs. */
  readonly poolCodes = new Map<string, string>();

  /** When the price records of the two fixture sources were written. */
  priceWritten = { reflector: 1_700_000_100n, chainlink: 1_700_000_200n };
  readonly priceSources = new Map<string, "reflector" | "chainlink">();

  private under: LocalChain | null = null;
  /** Lays this chain over another fixture, which answers everything that is not an asset group's: one ledger for both. */
  over(under: LocalChain): this {
    this.under = under;
    for (const key of ["ledger", "included", "contracts", "sent"] as const) {
      Object.defineProperty(this, key, { get: () => under[key], set: (value) => { (under as unknown as Record<string, unknown>)[key] = value; } });
    }
    return this;
  }

  override client() {
    const inner = ((this.under?.client() ?? LocalChain.prototype.client.call(this)) as ReturnType<LocalChain["client"]>).rpc();
    return createChainClient({ rpcUrl: "https://fixture.invalid", server: this.wrap(inner) });
  }

  private wrap(inner: Promise<unknown>): RpcPort {
    const base = async () => (await inner) as unknown as Record<string, (...a: unknown[]) => Promise<never>>;
    const forward = (name: string) => async (...args: unknown[]) => (await base())[name]!(...args);
    const invoke = (tx: Transaction) => tx.operations[0] as unknown as { func: xdr.HostFunction; auth?: xdr.SorobanAuthorizationEntry[] };
    const callOf = (func: xdr.HostFunction) => {
      if (func.type !== "hostFunctionTypeInvokeContract") return null;
      const call = func.invokeContract;
      return { contract: Address.fromScAddress(call.contractAddress).toString(), fn: call.functionName.toString(), args: call.args, raw: call };
    };
    const reply = (retval: xdr.ScVal, auth: xdr.SorobanAuthorizationEntry[] = []) => ({
      _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], minResourceFee: "5000",
      transactionData: new SorobanDataBuilder().setResourceFee(5000n), result: { auth, retval },
    });
    const port = {
      getNetwork: forward("getNetwork"), getAccount: forward("getAccount"), getLatestLedger: forward("getLatestLedger"),
      simulateTransaction: async (tx: Transaction, resources: unknown, mode?: string): Promise<unknown> => {
        const { func, auth } = invoke(tx);
        const call = callOf(func);
        const restoring = this.asleep && call?.contract === REVIEWED_COINS.EURC.contract && mode !== "record"
          ? { restorePreamble: { minResourceFee: "5000", transactionData: new SorobanDataBuilder().setReadWrite([this.asleep]) } } : {};
        const vault = call && this.find(call.contract);
        const source = call && this.priceSources.get(call.contract);
        if (source) return reply(struct({ price: i128(1n), timestamp: u64(this.priceWritten[source]) }));
        if (call && call.contract === REVIEWED_COINS.EURC.contract && call.fn === "balance") return { ...reply(i128(this.balanceOf(call.contract, String(scValToNative(call.args[0]!))))), ...restoring };
        if (call && call.contract === REVIEWED_COINS.EURC.contract && call.fn === "authorized") return reply(xdr.ScVal.scvBool(!this.frozen.has(String(scValToNative(call.args[0]!)))));
        if (!call || !vault) return { ...(await forward("simulateTransaction")(tx, resources, mode) as object), ...restoring };
        const value = this.view(vault, call);
        if (typeof value === "number") return { _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], error: `HostError: Error(Contract, #${value})` };
        if (value) return reply(value, mode === "record" ? [] : auth ?? []);
        return reply(none(), mode === "record" ? this.required(vault, call) : auth ?? []);
      },
      sendTransaction: async (tx: Transaction) => {
        const { func, auth } = invoke(tx);
        const call = callOf(func);
        const create = func.type === "hostFunctionTypeCreateContractV2" ? func.createContractV2 : null;
        const wasm = create && Buffer.from((create.executable as unknown as { wasmHash: { toXdr(): Uint8Array } }).wasmHash.toXdr()).toString("hex");
        const role = (Object.entries(PINS).find(([, pin]) => pin === wasm)?.[0]) as "vault" | undefined;
        const vault = call && this.find(call.contract);
        if (!role && !vault) {
          // A transfer of the euro test coin from an account: its balances move with it.
          if (call?.contract === REVIEWED_COINS.EURC.contract && call.fn === "transfer" && this.send !== "DROP") {
            const [from, to, amount] = [String(scValToNative(call.args[0]!)), String(scValToNative(call.args[1]!)), native<bigint>(call.args[2]!)];
            this.move(call.contract, from, -amount);
            this.move(call.contract, to, amount);
          }
          return forward("sendTransaction")(tx);
        }
        const hash = Buffer.from(tx.hash()).toString("hex");
        this.sent.push(hash);
        if (call) {
          this.calls.push({
            fn: call.fn, contract: call.contract, source: tx.source, signers: (auth ?? []).flatMap((a) => (a.credentials.type === "sorobanCredentialsSourceAccount"
              ? [tx.source] : [Address.fromScAddress((a.credentials as unknown as { address: xdr.SorobanAddressCredentials }).address.address).toString()])),
          });
        }
        if (this.send === "DROP") throw new Error("FIXTURE connection reset before the request arrived");
        this.included.add(hash);
        this.ledger++;
        if (role) this.create(tx.source, role, wasm!, create!);
        else {
          const holdings = () => [vault!.free[0] + vault!.inPools[0], vault!.free[1] + vault!.inPools[1]] as const;
          const before = holdings();
          this.applyCall(hash, vault!, call!);
          const after = holdings();
          // Whatever the vault gained or paid came from, or went to, the member the call names first; a payout, the holder.
          if (before[0] !== after[0] || before[1] !== after[1]) {
            const member = String(scValToNative(call!.args[call!.fn === "pay_out_former" ? 1 : 0]!));
            this.move(vault!.usdc, member, before[0] - after[0]);
            this.move(vault!.xlm, member, before[1] - after[1]);
          }
        }
        if (this.send === "LOSE_RESPONSE") throw new Error("FIXTURE response lost");
        return { status: "PENDING", hash };
      },
      getTransaction: async (hash: string) => {
        const found = await (await base()).getTransaction!(hash) as unknown as { status: string };
        const value = this.returns.get(hash);
        return found.status === "SUCCESS" && value ? { ...found, returnValue: value } : found;
      },
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        const [key] = keys as [xdr.LedgerKey];
        const classic = keys.length === 1 && key.type !== "contractData" ? this.classic.get(key.toXdr("base64")) : undefined;
        if (classic) return { latestLedger: this.ledger, entries: [{ val: classic }] };
        // The account check asks for several entries at once: those are the accounts', not a group's.
        if (keys.length === 1 && key.type === "contractData") {
          const contract = Address.fromScAddress(key.contractData.contract).toString();
          const vault = this.find(contract);
          if (vault && key.contractData.key.type === "scvVec") {
            return { latestLedger: this.ledger, entries: [{ val: { type: "contractData", contractData: { val: u32(vault.version) } } }] };
          }
          const code = this.poolCodes.get(contract);
          if (code && key.contractData.key.type === "scvLedgerKeyContractInstance") {
            const instance = { executable: { type: "contractExecutableWasm", wasmHash: { toXdr: () => Buffer.from(code, "hex") } }, storage: null };
            return { latestLedger: this.ledger, entries: [{ val: { type: "contractData", contractData: { val: { type: "scvContractInstance", instance } } } }] };
          }
          if (this.upgraded.has(contract)) {
            const instance = { executable: { type: "contractExecutableWasm", wasmHash: { toXdr: () => Buffer.alloc(32, 9) } }, storage: null };
            return { latestLedger: this.ledger, entries: [{ val: { type: "contractData", contractData: { val: { type: "scvContractInstance", instance } } } }] };
          }
        }
        return forward("getLedgerEntries")(...keys);
      },
      getHealth: async () => ({ status: "healthy", oldestLedger: 1, latestLedger: this.ledger }),
      getEvents: async () => ({ events: [], cursor: "0-0", latestLedger: this.ledger }),
    };
    return port as unknown as RpcPort;
  }

  private create(source: string, role: "mandate" | "authority" | "vault", wasmHash: string, create: xdr.CreateContractArgsV2) {
    const raw = (create.contractIdPreimage as unknown as { fromAddress: { salt: Buffer | { toBytes(): Uint8Array } } }).fromAddress.salt;
    const id = contractIdFor(TESTNET_PASSPHRASE, source, Buffer.from("toBytes" in raw ? raw.toBytes() : raw));
    this.contracts.set(id, { wasmHash, rules: [], nextId: 0 });
    checkArgs(role, "__constructor", create.constructorArgs);
    this.pending.push({ id, role, args: create.constructorArgs });
    if (role !== "vault") return;
    const config = create.constructorArgs[0]!;
    const fields = native<Record<string, unknown>>(config) as { mode: number; mandate: string; authority: string; usdc: string; xlm: string };
    const m = this.pending.find((p) => p.id === fields.mandate)!.args;
    this.vaults.set(id, {
      addresses: { mandate: fields.mandate, authority: fields.authority, vault: id }, config,
      mandateConfig: Object.fromEntries(BUILT.mandate.functions.__constructor!.map(([name], i) => [name, m[i]!])),
      usdc: fields.usdc, xlm: fields.xlm,
      version: 0, proposal: null, approved: new Set(), active: null, free: [0n, 0n], inPools: [0n, 0n], pool: null,
      shares: new Map(), locked: new Map(), requests: new Map(), opIds: new Set(), priceError: null, band: [9n, 100n, 11n, 100n],
    });
  }

  private total(v: AssetVault) { return [...v.shares.values()].reduce((a, b) => a + b, 0n); }
  private owed(v: AssetVault, shares: bigint): [bigint, bigint] {
    const total = this.total(v);
    return total === 0n ? [0n, 0n] : [((v.free[0] + v.inPools[0]) * shares) / total, ((v.free[1] + v.inPools[1]) * shares) / total];
  }

  private view(v: AssetVault, call: { contract: string; fn: string; args: readonly xdr.ScVal[] }): xdr.ScVal | number | null {
    const role = (Object.entries(v.addresses).find(([, a]) => a === call.contract)![0]) as Role;
    checkArgs(role, call.fn, call.args);
    const answer = this.answer(v, role, call);
    return answer === undefined || typeof answer === "number" ? answer ?? null : build(role, BUILT[role].returns[call.fn]!, answer.value);
  }

  /** The plain value of a read; a number is a contract error; undefined is a call that changes state. */
  private answer(v: AssetVault, role: Role, call: { fn: string; args: readonly xdr.ScVal[] }): { value: unknown } | number | undefined {
    const text = (i: number) => String(scValToNative(call.args[i]!));
    const held = [v.free[0] + v.inPools[0], v.free[1] + v.inPools[1]] as const;
    const value = (x: unknown) => ({ value: x });
    const band = () => ({ lo_num: v.band[0], lo_den: v.band[1], hi_num: v.band[2], hi_den: v.band[3] });
    switch (call.fn) {
      case "config": return value(role === "vault" ? v.config : role === "mandate" ? v.mandateConfig : [v.addresses.mandate, v.addresses.vault]);
      case "active": {
        const a = v.active;
        return value(a ? { agent_revoked: a.revoked, epoch: a.epoch, hash: a.hash, params: a.params, paused: a.paused } : null);
      }
      case "consent": {
        if (!v.active) return 912;
        const holder = text(0);
        const members = native<{ members: string[] }>(v.active.params).members;
        return value({ member: members.includes(holder), pending: false, approved: v.approved.has(`${v.active.hash}:${holder}`), active_since: v.active.since });
      }
      case "proposal": return value(v.proposal ? { params: v.proposal.params, hash: v.proposal.hash, proposer: v.proposal.proposer, proposed_at: 1n } : null);
      case "approved": return value(v.approved.has(`${hexOf(call.args[0]!)}:${text(1)}`));
      case "book": return value({
        earmark_epoch: [0, 0], earmarked: [0n, 0n], free: v.free, locked: [...v.locked.values()].reduce((a, b) => a + b, 0n), priced_life_ppm: 0n,
        total_shares: this.total(v),
      });
      case "valuation": return value(held);
      case "pools": return v.poolsUnread ? 1 : value(v.pool ? [{ asset: 0, pool: v.pool }] : []);
      case "holders": return value([...v.shares].filter(([, n]) => n > 0n).map(([a]) => a));
      case "shares": return value(v.shares.get(text(0)) ?? 0n);
      case "locked": return value(v.locked.get(text(0)) ?? 0n);
      case "preview_redeem": return value(this.owed(v, native<bigint>(call.args[0]!)));
      case "price": return v.priceError ?? value(band());
      case "preview_deposit": {
        const [asset, amount] = [native<number>(call.args[0]!), native<bigint>(call.args[1]!)];
        const priced = Number(native<{ mode: number }>(v.config).mode) === 2 && held[asset === 0 ? 1 : 0] > 0n;
        if (priced && v.priceError) return v.priceError;
        return value({ ...band(), held: held[0] + held[1], priced, shares: amount, value: priced ? amount : 0n });
      }
      case "preview_deposit_ratio": {
        const [usdc, xlm] = [native<bigint>(call.args[0]!), native<bigint>(call.args[1]!)];
        return value([usdc + xlm, usdc, xlm]);
      }
      case "request": {
        const r = v.requests.get(`${text(0)}:${hexOf(call.args[1]!)}`);
        return value(r ? { deadline: r.deadline, earmark: r.earmark, epoch: [0, 0], min_usdc: r.minUsdc, min_xlm: r.minXlm, shares: r.shares } : null);
      }
      case "process_redemption": {
        const r = v.requests.get(`${text(0)}:${hexOf(call.args[1]!)}`);
        if (!r) return 832;
        const due = this.owed(v, r.shares);
        if (due[0] < r.minUsdc || due[1] < r.minXlm) return 829;
        if (due[0] > v.free[0] || due[1] > v.free[1]) return 831;
        return value(due);
      }
      case "release_excess": return value([0n, 0n]);
      default: return undefined;
    }
  }

  /** The authorization a recording simulation would ask for: the first address named, with a deposit's transfers. */
  private required(v: AssetVault, call: { contract: string; fn: string; args: readonly xdr.ScVal[]; raw: xdr.InvokeContractArgs }): xdr.SorobanAuthorizationEntry[] {
    if (["activate", "process_redemption", "release_excess"].includes(call.fn)) return [];
    // Past its deadline anyone may cancel a request, with no authorization.
    if (call.fn === "cancel_redeem" && (v.requests.get(`${String(scValToNative(call.args[1]!))}:${hexOf(call.args[2]!)}`)?.deadline ?? 0n) < this.clock()) return [];
    const signer = String(scValToNative(call.args[0]!));
    const node = (args: xdr.InvokeContractArgs, subs: xdr.SorobanAuthorizedInvocation[] = []) => new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(args), subInvocations: subs,
    });
    const transfer = (token: string, amount: xdr.ScVal) => node(new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(token).toScAddress(), functionName: "transfer", args: [call.args[0]!, addr(call.contract), amount],
    }));
    const subs = call.fn === "deposit" ? [transfer(native<number>(call.args[2]!) === 0 ? v.usdc : v.xlm, call.args[3]!)]
      : call.fn === "deposit_ratio" ? ([[v.usdc, call.args[2]!], [v.xlm, call.args[3]!]] as const).filter(([, n]) => native<bigint>(n) > 0n).map(([t, n]) => transfer(t, n))
      : [];
    return [new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
        address: Address.fromString(signer).toScAddress(), nonce: BigInt(this.ledger++), signatureExpirationLedger: 0, signature: none(),
      })),
      rootInvocation: node(call.raw, subs),
    })];
  }

  private applyCall(hash: string, v: AssetVault, call: { fn: string; args: readonly xdr.ScVal[] }) {
    const text = (i: number) => String(scValToNative(call.args[i]!));
    const big = (i: number) => native<bigint>(call.args[i]!);
    const once = (i: number) => {
      const id = hexOf(call.args[i]!);
      if (v.opIds.has(id)) throw new Error("FIXTURE this operation ID was used");
      v.opIds.add(id);
      return id;
    };
    switch (call.fn) {
      case "propose": {
        const params = call.args[1]!;
        v.proposal = { params, hash: createHash("sha256").update(params.toXdr()).digest("hex"), proposer: text(0) };
        v.version++;
        v.approved = new Set();
        break;
      }
      case "approve": v.approved.add(`${hexOf(call.args[1]!)}:${text(0)}`); break;
      case "activate": {
        v.active = { params: v.proposal!.params, hash: v.proposal!.hash, epoch: (v.active?.epoch ?? 0) + 1, paused: false, revoked: false, since: this.clock() };
        v.proposal = null;
        break;
      }
      // As the contract: the rules in force pause, and the open proposal goes, whichever it is.
      case "pause": if (v.active) v.active.paused = true; v.proposal = null; v.approved = new Set(); break;
      case "revoke_agent": if (v.active) v.active.revoked = true; break;
      case "deposit": {
        once(7);
        const asset = native<number>(call.args[2]!) as 0 | 1;
        v.free[asset] += big(3);
        v.shares.set(text(1), (v.shares.get(text(1)) ?? 0n) + big(3));
        break;
      }
      case "deposit_ratio": {
        once(7);
        const [usdc, xlm] = [big(2), big(3)];
        const shares = usdc + xlm;
        v.free = [v.free[0] + usdc, v.free[1] + xlm];
        v.shares.set(text(1), (v.shares.get(text(1)) ?? 0n) + shares);
        break;
      }
      case "redeem_in_kind": {
        once(5);
        const due = this.owed(v, big(1));
        v.free = [v.free[0] - due[0], v.free[1] - due[1]];
        v.shares.set(text(0), v.shares.get(text(0))! - big(1));
        break;
      }
      case "request_redeem": {
        const id = once(5);
        v.requests.set(`${text(0)}:${id}`, { member: text(0), id, shares: big(1), minUsdc: big(2), minXlm: big(3), deadline: big(4), earmark: [0n, 0n] });
        v.locked.set(text(0), (v.locked.get(text(0)) ?? 0n) + big(1));
        break;
      }
      case "cancel_redeem": {
        const key = `${text(1)}:${hexOf(call.args[2]!)}`;
        v.locked.set(text(1), v.locked.get(text(1))! - v.requests.get(key)!.shares);
        v.requests.delete(key);
        break;
      }
      case "unwind_for_exit": {
        v.free = [v.free[0] + v.inPools[0], v.free[1] + v.inPools[1]];
        v.inPools = [0n, 0n];
        v.pool = null;
        break;
      }
      case "pay_out_former": {
        const due = this.owed(v, v.shares.get(text(1))!);
        v.free = [v.free[0] - due[0], v.free[1] - due[1]];
        v.shares.delete(text(1));
        break;
      }
      case "process_redemption": {
        const key = `${text(0)}:${hexOf(call.args[1]!)}`;
        const r = v.requests.get(key)!;
        const due = this.owed(v, r.shares);
        v.free = [v.free[0] - due[0], v.free[1] - due[1]];
        v.shares.set(r.member, v.shares.get(r.member)! - r.shares);
        v.locked.set(r.member, v.locked.get(r.member)! - r.shares);
        v.requests.delete(key);
        this.returns.set(hash, build("vault", "(I128,I128)", due));
        break;
      }
      default: throw new Error(`FIXTURE has no ${call.fn}`);
    }
  }
}
