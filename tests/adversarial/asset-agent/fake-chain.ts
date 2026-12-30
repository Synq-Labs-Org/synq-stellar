/**
 * TEST ONLY: LOCAL_UNIT stand-in for the Soroban RPC with one asset group on it. No network, no contract code: its
 * `execute` moves numbers and refuses only the obvious. What the contracts refuse is shown against the contracts
 * themselves in ./contracts. The SDK, pipeline, ledger and database are the real ones.
 */
import { createHash, randomUUID } from "node:crypto";
import { Account, Address, Keypair, nativeToScVal, scValToNative, SorobanDataBuilder, StrKey, Transaction, xdr } from "../../../packages/identity/test/sdk.ts";
import { findGroup, type AssetGroup, type PoolReview } from "../../../packages/asset-groups/src/index.ts";
import { createChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import type { Pool } from "../../../packages/ledger/src/index.ts";
import { assetParamsToScVal, encodeAssetParams, type AssetMandateParams } from "../../../packages/mandate/src/index.ts";
import { baseParams, contract, LIMIT, UNIT, ZERO_TERMS } from "../../../packages/mandate/test/asset-helpers.ts";
import { REVIEWED_COINS } from "../../../packages/schemas/src/coins.ts";
import { baseAssetOf, PINNED_ORACLE, PINNED_POOL_CODE } from "../../../packages/asset-groups/src/index.ts";

export { UNIT, contract };
export const RATE = 1_000_000_000_000n;
export const HASHES = { mandate: "a1".repeat(32), authority: "a2".repeat(32), vault: "a3".repeat(32), pool: PINNED_POOL_CODE };

/** ScVal of a plain value as a contract returns it. */
function val(v: unknown): xdr.ScVal {
  if (v === null || v === undefined) return xdr.ScVal.scvVoid();
  if (typeof v === "boolean") return xdr.ScVal.scvBool(v);
  if (typeof v === "number") return xdr.ScVal.scvU32(v);
  if (typeof v === "bigint") return nativeToScVal(v, { type: "i128" });
  if (typeof v === "string") return /^[CG][A-Z2-7]{55}$/.test(v) ? Address.fromString(v).toScVal() : xdr.ScVal.scvSymbol(v);
  if (v instanceof Uint8Array) return xdr.ScVal.scvBytes(Buffer.from(v));
  if (Array.isArray(v)) return xdr.ScVal.scvVec(v.map(val));
  return xdr.ScVal.scvMap(Object.keys(v).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: val((v as Record<string, unknown>)[k]) })));
}
const u64 = (n: bigint) => nativeToScVal(n, { type: "u64" });
const hex = (b: unknown) => Buffer.from(b as Uint8Array).toString("hex");

/** The fixture's pools are on no list, so the build's own review would lend them nothing. */
export const passes = async (_client: unknown, pool: string, token: string): Promise<PoolReview> => (
  { pool, token, verdict: "OK", refusals: [], warnings: [] });

export class AssetChain {
  readonly agent = Keypair.random();
  readonly source = Keypair.random();
  readonly chainGroupId = createHash("sha256").update(randomUUID()).digest("hex");
  readonly addresses: AssetGroup["addresses"];
  /** The first slot: a euro group's is the reviewed EURC contract, which the database asks for. */
  readonly usdc: string;
  readonly xlm = contract(13);
  readonly pools = [contract(20), contract(21), contract(22)];
  params: AssetMandateParams;
  epoch = 1;
  paused = false;
  agentRevoked = false;
  free: [bigint, bigint] = [1_000n * UNIT, 0n];
  earmarked: [bigint, bigint] = [0n, 0n];
  totalShares = 1_000n * UNIT;
  locked = 0n;
  /** bTokens by `pool/asset`. */
  readonly positions = new Map<string, bigint>();
  rate = RATE;
  liquidity = 1_000_000n * UNIT;
  readonly leases: { id: bigint; asset: number; epoch: number; spent: bigint; revoked: boolean }[] = [];
  readonly nonces = new Set<string>();
  /** The authority's spending period of each asset. */
  readonly periods = new Map<number, { start: bigint; used: bigint }>();
  /** `execute` reports this much less than it moved. */
  shortfall = 0n;
  holders: string[];
  approved: Set<string>;
  codes: Record<string, string> = {};
  send: "ACCEPT" | "LOSE_RESPONSE" | "DROP" = "ACCEPT";
  offsetSeconds = 0;
  ledger = 1000;
  unreadable = new Set<string>();
  /** Awaited before a read or simulation is answered. */
  onCall: ((fn: string, mode: string | undefined) => Promise<void> | void) | null = null;
  /** Every transaction handed to the node. */
  readonly sent: Transaction[] = [];
  private readonly results = new Map<string, { status: "SUCCESS" | "FAILED"; value?: xdr.ScVal }>();

  constructor(over: Parameters<typeof baseParams>[0] = {}, now = BigInt(Math.floor(Date.now() / 1000))) {
    const id = () => StrKey.encodeContract(createHash("sha256").update(randomUUID()).digest());
    this.addresses = { mandate: id(), authority: id(), vault: id() };
    this.usdc = over.mode === "EURC_ONLY" ? REVIEWED_COINS.EURC.contract : contract(12);
    this.params = baseParams({
      groupId: this.chainGroupId, networkId: createChainClient({ rpcUrl: "https://fixture.invalid" }).network.networkId,
      vault: this.addresses.vault, authority: this.addresses.authority, agent: this.agent.publicKey(), usdc: this.usdc, xlm: this.xlm,
      assets: [LIMIT, ZERO_TERMS], pools: this.rules([[0, 0]]),
      agentExpiresAt: now + 2_000_000n, approvalDeadline: now + 86_400n, expiresAt: now + 3_000_000n, ...over,
    });
    this.holders = [...this.params.members];
    this.approved = new Set(this.holders);
  }

  /** Terms rows for (pool number, asset) pairs, in the order the terms require. */
  rules(pairs: readonly (readonly [number, 0 | 1])[]) {
    return pairs.map(([n, asset]) => ({ pool: this.pools[n]!, asset, wasmHash: HASHES.pool, maxExposureBps: 8_000 }))
      .sort((a, b) => (a.pool === b.pool ? a.asset - b.asset : Buffer.compare(Address.fromString(a.pool).toScAddress().toXdr(), Address.fromString(b.pool).toScAddress().toXdr())));
  }

  get hash() { return encodeAssetParams(this.params).hash; }
  private now() { return Math.floor(Date.now() / 1000) + this.offsetSeconds; }
  client() { return createChainClient({ rpcUrl: "https://fixture.invalid", server: this.port() }); }

  /** The group's rows, as the store would have written them. */
  async register(pool: Pool): Promise<AssetGroup> {
    const user = randomUUID();
    const group = randomUUID();
    await pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1,'member',$2)", [user, this.params.networkId]);
    await pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1,$2,'group',$3)", [group, this.chainGroupId, user]);
    await pool.query(
      `INSERT INTO asset_groups (group_id, mode, base_asset, interface_version, registry_version, usdc, xlm, founders, priced_allowed,
         mandate, authority, vault, mandate_wasm, authority_wasm, vault_wasm, ready_at, created_by)
       VALUES ($1,$2,$3,1,1,$4,$5,$6,false,$7,$8,$9,$10,$11,$12,now(),$13)`,
      [group, this.params.mode, baseAssetOf(this.params.mode), this.usdc, this.xlm, [...this.params.members],
        this.addresses.mandate, this.addresses.authority, this.addresses.vault, HASHES.mandate, HASHES.authority, HASHES.vault, user]);
    return (await findGroup(pool, group))!;
  }

  /** The price sources the vault was built with, as the contract holds them. */
  oracle = PINNED_ORACLE;
  private oracleFields() {
    const bytes = (h: string) => Buffer.from(h, "hex");
    const o = this.oracle;
    return { reflector: o.reflector, reflector_hash: bytes(o.reflectorHash), chainlink: o.chainlink, chainlink_hash: bytes(o.chainlinkHash), feed_xlm: bytes(o.feedXlm), feed_usdc: bytes(o.feedUsdc) };
  }

  private read(target: string, fn: string, args: readonly xdr.ScVal[]): xdr.ScVal {
    const { mandate, authority, vault } = this.addresses;
    const native = args.map((a) => scValToNative(a) as unknown);
    const mode = { USDC_ONLY: 0, XLM_ONLY: 1, MIXED: 2, EURC_ONLY: 0 }[this.params.mode];
    const both = { mode, usdc: this.usdc, xlm: this.xlm };
    if (fn === "config" && target === vault) return val({ ...both, mandate, authority, allow_priced_deposit: false, oracle: this.params.mode === "MIXED" ? [this.oracleFields()] : [] });
    if (fn === "config" && target === mandate) {
      return val({ ...both, vault, authority, group_id: Buffer.from(this.chainGroupId, "hex"), vault_hash: Buffer.from(HASHES.vault, "hex"),
        authority_hash: Buffer.from(HASHES.authority, "hex"), founders: [...this.params.members] });
    }
    if (fn === "config") return val([mandate, vault]);
    if (fn === "active") {
      const fields = { active_since: u64(1n), agent_revoked: val(this.agentRevoked), epoch: val(this.epoch),
        hash: val(Buffer.from(this.hash, "hex")), params: assetParamsToScVal(this.params), paused: val(this.paused) };
      return xdr.ScVal.scvMap(Object.entries(fields).map(([k, v]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: v })));
    }
    if (fn === "approved") return val(native[0] !== undefined && this.approved.has(native[1] as string));
    if (fn === "book") return val({ free: this.free, earmarked: this.earmarked, total_shares: this.totalShares, locked: this.locked });
    if (fn === "pools") return val([...this.positions].filter(([, b]) => b > 0n).map(([k]) => ({ pool: k.split("/")[0], asset: Number(k.split("/")[1]) })));
    if (fn === "holders") return val(this.holders);
    if (fn === "get_reserve") {
      const asset = native[0] === this.usdc ? 0 : 1;
      return val({ config: { index: asset }, data: { b_rate: this.rate, b_supply: 1_000_000_000n * UNIT, d_rate: RATE, d_supply: 0n } });
    }
    if (fn === "get_positions") {
      return xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("supply"), val: xdr.ScVal.scvMap(
        [0, 1].filter((a) => this.positions.has(`${target}/${a}`))
          .map((a) => new xdr.ScMapEntry({ key: xdr.ScVal.scvU32(a), val: val(this.positions.get(`${target}/${a}`)!) }))) })]);
    }
    if (fn === "balance") return val(this.liquidity);
    if (fn === "root") {
      const lease = this.leases.find((l) => l.epoch === native[0] && l.asset === native[1]);
      return lease ? u64(lease.id) : val(null);
    }
    if (fn === "lease") {
      const lease = this.leases.find((l) => l.id === native[0]);
      return lease ? val({ spent: lease.spent, revoked: lease.revoked, holder: this.params.agent }) : val(null);
    }
    throw new Error(`fixture has no ${fn}`);
  }

  private apply(fn: string, args: readonly xdr.ScVal[]): { status: "SUCCESS" | "FAILED"; value?: xdr.ScVal } {
    const failed = { status: "FAILED" as const };
    if (this.paused || this.agentRevoked) return failed;
    if (fn === "open_root") {
      const asset = scValToNative(args[1]!) as number;
      if (this.leases.some((l) => l.epoch === this.epoch && l.asset === asset)) return failed;
      const id = BigInt(this.leases.length + 1);
      this.leases.push({ id, asset, epoch: this.epoch, spent: 0n, revoked: false });
      return { status: "SUCCESS", value: u64(id) };
    }
    const t = scValToNative(args[0]!) as { action: number; pool: string; asset: string; amount: bigint; min_effect: bigint; nonce: Uint8Array; deadline: bigint; mandate_hash: Uint8Array; epoch: number; lease: bigint };
    const asset = t.asset === this.usdc ? 0 : 1;
    const key = `${t.pool}/${asset}`;
    const lease = this.leases.find((l) => l.id === t.lease);
    if (hex(t.mandate_hash) !== this.hash || t.epoch !== this.epoch || this.nonces.has(hex(t.nonce)) || BigInt(this.now()) > t.deadline || !lease) return failed;
    const b = this.positions.get(key) ?? 0n;
    const value = (x: bigint) => (x * this.rate) / RATE;
    let effect: bigint;
    if (t.action === 1) {
      const minted = (t.amount * RATE) / this.rate;
      effect = value(b + minted) - value(b);
      if (effect < t.min_effect || t.amount > this.free[asset]) return failed;
      this.positions.set(key, b + minted);
      this.free[asset] -= t.amount;
      lease.spent += t.amount;
      const window = this.periods.get(asset) ?? { start: BigInt(this.now()), used: 0n };
      this.periods.set(asset, { start: window.start, used: window.used + t.amount });
    } else {
      effect = t.amount;
      if (t.amount > value(b) || effect < t.min_effect) return failed;
      this.positions.set(key, b - (t.amount * RATE + this.rate - 1n) / this.rate);
      this.free[asset] += t.amount;
    }
    this.nonces.add(hex(t.nonce));
    return { status: "SUCCESS", value: val(effect - this.shortfall) };
  }

  private entry(key: xdr.LedgerKey): unknown {
    if (key.type !== "contractData") return null;
    const contractId = Address.fromScAddress(key.contractData.contract).toString();
    const data = (v: unknown) => ({ val: { type: "contractData", contractData: { val: v } } });
    if (key.contractData.key.type === "scvLedgerKeyContractInstance") {
      const named = Object.entries(this.addresses).find(([, a]) => a === contractId);
      const code = this.codes[contractId] ?? (named ? HASHES[named[0] as keyof typeof HASHES] : this.pools.includes(contractId) ? HASHES.pool : null);
      if (!code) return null;
      const executable = { type: "contractExecutableWasm", wasmHash: { toXdr: () => Buffer.from(code, "hex") } };
      return data({ type: "scvContractInstance", instance: { executable, storage: null } });
    }
    const [name, first, nonce] = scValToNative(key.contractData.key) as unknown[];
    if (name === "Period" && this.periods.has(first as number)) {
      const { start, used } = this.periods.get(first as number)!;
      return data(xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("start"), val: u64(start) }), new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("used"), val: val(used) })]));
    }
    return name === "Nonce" && this.nonces.has(hex(nonce)) ? data(val(true)) : null;
  }

  private port(): RpcPort {
    const port = {
      getNetwork: async () => ({ passphrase: TESTNET_PASSPHRASE }),
      getAccount: async (id: string) => new Account(id, String(100 + this.sent.length)),
      getLatestLedger: async () => ({ id: "FIXTURE", sequence: this.ledger, closeTime: String(this.now()) }),
      simulateTransaction: async (tx: Transaction, _r: unknown, mode?: string) => {
        const operation = tx.operations[0] as unknown as { func: xdr.HostFunction; auth?: xdr.SorobanAuthorizationEntry[] };
        if (operation.func.type !== "hostFunctionTypeInvokeContract") throw new Error("fixture: not a call");
        const call = operation.func.invokeContract;
        const target = Address.fromScAddress(call.contractAddress).toString();
        const fn = call.functionName.toString();
        await this.onCall?.(fn, mode);
        const ok = (auth: xdr.SorobanAuthorizationEntry[], retval: xdr.ScVal) => ({
          _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], minResourceFee: "5000",
          transactionData: new SorobanDataBuilder().setResourceFee(5000n), result: { auth, retval },
        });
        if (this.unreadable.has(fn)) return { _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], error: "FIXTURE unreadable" };
        if (fn !== "execute" && fn !== "open_root") return ok([], this.read(target, fn, call.args));
        if (mode !== "record") return ok(operation.auth ?? [], xdr.ScVal.scvVoid());
        const who = fn === "open_root" ? String(scValToNative(call.args[0]!)) : String((scValToNative(call.args[0]!) as { agent: string }).agent);
        return ok([new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
            address: Address.fromString(who).toScAddress(), nonce: BigInt(this.ledger++), signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
          })),
          rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call), subInvocations: [] }),
        })], xdr.ScVal.scvVoid());
      },
      sendTransaction: async (tx: Transaction) => {
        const hash = Buffer.from(tx.hash()).toString("hex");
        this.sent.push(tx);
        if (this.send === "DROP") throw new Error("FIXTURE reset before the request arrived");
        const call = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func;
        if (call.type !== "hostFunctionTypeInvokeContract") throw new Error("fixture: not a call");
        this.results.set(hash, this.apply(call.invokeContract.functionName.toString(), call.invokeContract.args));
        this.ledger++;
        if (this.send === "LOSE_RESPONSE") throw new Error("FIXTURE response lost");
        return { status: "PENDING", hash };
      },
      getTransaction: async (hash: string) => {
        const found = this.results.get(hash);
        return {
          txHash: hash, latestLedger: this.ledger, latestLedgerCloseTime: String(this.now()), oldestLedger: 1, oldestLedgerCloseTime: String(this.now() - 100_000),
          ...(found ? { status: found.status, ledger: this.ledger, resultXdr: { feeCharged: 3000n }, returnValue: found.value } : { status: "NOT_FOUND" }),
        };
      },
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({ latestLedger: this.ledger, entries: keys.map((k) => this.entry(k)).filter(Boolean) }),
    };
    return port as unknown as RpcPort;
  }

  /** Calls of one contract function among everything sent. */
  calls(fn: string): number {
    return this.sent.filter((tx) => {
      const func = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func;
      return func.type === "hostFunctionTypeInvokeContract" && func.invokeContract.functionName.toString() === fn;
    }).length;
  }
}
