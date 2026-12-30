/**
 * TEST ONLY: LOCAL_UNIT. The identity-api LocalChain, plus just enough mandate, authority, vault and receiver state for
 * the wiring flow. It runs no contract code and verifies no signature: nothing here says how the contracts behave.
 */
import { createHash } from "node:crypto";
import { Address, nativeToScVal, scValToNative, SorobanDataBuilder, Transaction, xdr } from "../../../packages/identity/test/sdk.ts";
import { createChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { GROUP_WASM_PINS } from "../../../packages/ledger/src/index.ts";
import { contractIdFor } from "../../../packages/sponsor/src/index.ts";
import { LocalChain } from "../identity-api/local-chain.ts";

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k]! })));
const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
const u32 = (v: number) => nativeToScVal(v, { type: "u32" });
const u64 = (v: bigint) => nativeToScVal(v, { type: "u64" });
const addr = (a: string) => Address.fromString(a).toScVal();
const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
const bool = (v: boolean) => xdr.ScVal.scvBool(v);
const none = () => xdr.ScVal.scvVoid();
const hexOf = (v: xdr.ScVal) => Buffer.from(scValToNative(v) as Uint8Array).toString("hex");
const fieldOf = (map: xdr.ScVal, name: string) =>
  (map as Extract<xdr.ScVal, { type: "scvMap" }>).map!.find((e) => (e.key as Extract<xdr.ScVal, { type: "scvSymbol" }>).sym.toString() === name)!.val;

interface Proposal { params: xdr.ScVal; hash: string; proposer: string }
interface Group {
  mandate: { lastVersion: number; proposal: Proposal | null; approved: Set<string>; active: (Proposal & { epoch: number; paused: boolean; revoked: boolean }) | null };
  vault: { mandate: string; authority: string; asset: string; idle: bigint; position: bigint; shares: Map<string, bigint>; locked: Map<string, bigint>; intents: Map<string, { val: xdr.ScVal; cancelled: boolean }>; pools: Set<string>; debt: bigint; unpriced: boolean; venues: Map<string, FixtureHolding>; requests: Map<bigint, { member: string; shares: bigint; minOut: bigint; deadline: bigint; earmarked: bigint }>; nextRequest: bigint };
  lease: { id: bigint; holder: string; params: xdr.ScVal; hash: string; epoch: number } | null;
}

interface ChainEventRow { id: string; contract: string; ledger: number; txHash: string; topic: xdr.ScVal[]; value: xdr.ScVal }

/** A venue position of the fixture vault. `stuck`: the receipt token refuses to move to a smart account. */
export interface FixtureHolding { receipt: string; symbol: string; held: bigint; stuck: boolean }
/** Returned by a view for a call the fixture refuses. */
const REFUSED = Symbol("refused");

export class GroupChain extends LocalChain {
  /** Contract address to role, for the group contracts and receivers only. */
  readonly roles = new Map<string, "mandate" | "authority" | "vault" | "deposit-receiver" | "token" | "router" | "factory" | "swap">();
  private paying: { router: string; factory: string; feeRecipient: string; caps: [string, bigint][]; accountCode: string; verifier: string } | null = null;

  /** The payment router and account factory: the reads made of them, and the factory's `create`. No payment is ever run. */
  payments(config: NonNullable<GroupChain["paying"]> & { routerWasm: string; factoryWasm: string }) {
    this.paying = config;
    this.roles.set(config.router, "router");
    this.roles.set(config.factory, "factory");
    this.contracts.set(config.router, { wasmHash: config.routerWasm, rules: [], nextId: 0 });
    this.contracts.set(config.factory, { wasmHash: config.factoryWasm, rules: [], nextId: 0 });
  }
  private swapConfig: xdr.ScVal | null = null;
  /** The swap contract, with just the read made of it before a signature. No swap is ever run. */
  swaps(config: { contract: string; wasm: string; pool: string; poolCode: string; tokens: [string, string]; feeRecipient: string; caps: [string, bigint][] }) {
    this.roles.set(config.contract, "swap");
    this.contracts.set(config.contract, { wasmHash: config.wasm, rules: [], nextId: 0 });
    this.swapConfig = struct({
      pool: addr(config.pool), token0: addr(config.tokens[0]), token1: addr(config.tokens[1]), pool_code: bytes(config.poolCode), fee_to: addr(config.feeRecipient),
      fee_caps: xdr.ScVal.scvMap([...config.caps].sort(([a], [b]) => (a < b ? -1 : 1)).map(([t, cap]) => new xdr.ScMapEntry({ key: addr(t), val: i128(cap) }))),
    });
  }
  /** Receipt tokens of fixture venue positions, by address. */
  private readonly receipts = new Map<string, { vault: string; venue: string }>();
  private readonly groups = new Map<string, Group>();
  private readonly receivers = new Map<string, xdr.ScVal[]>();
  private readonly events: ChainEventRow[] = [];
  private readonly returns = new Map<string, xdr.ScVal>();
  readonly nonces = new Set<string>();

  /** What each group contract was constructed with, which is what it keeps in its instance. */
  private readonly built = new Map<string, xdr.ScVal[]>();
  /** `role.Name` (`mandate.vault`, `authority.Mandate`) stored as another address. */
  readonly broken = new Map<string, string>();

  protected override storageOf(contract: string): xdr.ScMapEntry[] | null {
    const role = this.roles.get(contract);
    const args = this.built.get(contract);
    if (!role || !args) return null;
    const held = (name: string, val: xdr.ScVal) => {
      const other = this.broken.get(`${role}.${name}`);
      return other === undefined ? val : addr(other);
    };
    const item = (name: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([sym(name)]), val });
    if (role === "authority") return [item("Mandate", held("Mandate", args[0]!)), item("Vault", held("Vault", args[1]!))];
    const at = role === "mandate" ? { vault: 1, authority: 2, asset: 3 } : role === "vault" ? { mandate: 0, authority: 1, asset: 2 } : null;
    return at && [item("Config", struct(Object.fromEntries(Object.entries(at).map(([name, i]) => [name, held(name, args[i]!)]))))];
  }

  private clock() { return BigInt(Math.floor(Date.now() / 1000) + this.offsetSeconds); }

  /** Gives a vault a venue position, as a purchase would have. */
  hold(vault: string, venue: string, holding: FixtureHolding) {
    this.group(vault).vault.venues.set(venue, holding);
    this.receipts.set(holding.receipt, { vault, venue });
    this.roles.set(holding.receipt, "token");
  }

  group(anyAddress: string): Group {
    let found = this.groups.get(anyAddress);
    if (!found) {
      found = {
        mandate: { lastVersion: 0, proposal: null, approved: new Set(), active: null },
        vault: { mandate: "", authority: "", asset: "", idle: 0n, position: 0n, shares: new Map(), locked: new Map(), intents: new Map(), pools: new Set(), debt: 0n, unpriced: false, venues: new Map(), requests: new Map(), nextRequest: 1n }, lease: null,
      };
      this.groups.set(anyAddress, found);
    }
    return found;
  }

  override client() {
    // The bare port: a client around it here would pass each read through the request's gate twice, and an action
    // with more than six reads at once would then wait on itself.
    const inner = Promise.resolve((this as unknown as { port(): RpcPort }).port());
    return createChainClient({ rpcUrl: "https://fixture.invalid", server: this.wrap(inner) });
  }

  private wrap(inner: Promise<unknown>): RpcPort {
    const base = async () => (await inner) as unknown as Record<string, (...a: unknown[]) => Promise<never>>;
    const invoke = (tx: Transaction) => (tx.operations[0] as unknown as { func: xdr.HostFunction; auth?: xdr.SorobanAuthorizationEntry[] });
    const callOf = (func: xdr.HostFunction) => {
      if (func.type !== "hostFunctionTypeInvokeContract") return null;
      const call = func.invokeContract;
      return { contract: Address.fromScAddress(call.contractAddress).toString(), fn: call.functionName.toString(), args: call.args, raw: call };
    };
    const reply = (retval: xdr.ScVal, auth: xdr.SorobanAuthorizationEntry[] = []) => ({
      _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], minResourceFee: "5000",
      transactionData: new SorobanDataBuilder().setResourceFee(5000n), result: { auth, retval },
    });
    const forward = (name: string) => async (...args: unknown[]) => (await base())[name]!(...args);

    const port = {
      getNetwork: forward("getNetwork"),
      getAccount: forward("getAccount"),
      getLatestLedger: forward("getLatestLedger"),
      simulateTransaction: async (tx: Transaction, resources: unknown, mode?: string) => {
        // Extending lifetimes, simulated for its rent: this chain keeps no lifetimes to charge for.
        if (tx.operations[0]?.type === "extendFootprintTtl") return { ...reply(none()), minResourceFee: "0" };
        const { func, auth } = invoke(tx);
        const call = callOf(func);
        const lent = call?.fn === "balance" ? this.lent(call.contract, String(scValToNative(call.args[0]!))) : null;
        if (lent !== null) return reply(i128(lent));
        if (!call || !this.roles.has(call.contract)) return forward("simulateTransaction")(tx, resources, mode);
        // An exit in kind answers with amounts, so only a recording for its signature asks for authorization.
        const value = call.fn === "redeem_in_kind" && mode !== undefined ? null : this.view(call.contract, call.fn, call.args);
        if (value === REFUSED) return { _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], error: "HostError: FIXTURE refusal" };
        if (value) return reply(value);
        if (mode !== "record") return reply(none(), auth ?? []);
        return reply(none(), this.required(call));
      },
      sendTransaction: async (tx: Transaction) => {
        const { func } = invoke(tx);
        const call = callOf(func);
        const create = func.type === "hostFunctionTypeCreateContractV2" ? func.createContractV2 : null;
        const wasm = create && Buffer.from((create.executable as unknown as { wasmHash: { toXdr(): Uint8Array } }).wasmHash.toXdr()).toString("hex");
        const role = (Object.entries(GROUP_WASM_PINS).find(([, pin]) => pin === wasm)?.[0]) as "mandate" | undefined;
        if (!role && !(call && this.roles.has(call.contract))) return forward("sendTransaction")(tx);
        const hash = Buffer.from(tx.hash()).toString("hex");
        this.sent.push(hash);
        if (this.send === "DROP") throw new Error("FIXTURE connection reset before the request arrived");
        this.included.add(hash);
        this.ledger++;
        if (role) this.create(tx.source, role, wasm!, create!);
        else this.applyCall(hash, call!);
        if (this.send === "LOSE_RESPONSE") throw new Error("FIXTURE response lost");
        return { status: "PENDING", hash };
      },
      getTransaction: async (hash: string) => {
        const found = await (await base()).getTransaction!(hash) as unknown as { status: string };
        const value = this.returns.get(hash);
        return found.status === "SUCCESS" && value ? { ...found, returnValue: value } : found;
      },
      getLedgerEntries: async (key: xdr.LedgerKey, ...more: xdr.LedgerKey[]): Promise<unknown> => {
        // Several at once, as the account and wiring checks ask: each answered for itself.
        if (more.length) {
          const found = await Promise.all([key, ...more].map((one) => port.getLedgerEntries(one) as Promise<{ entries: unknown[] }>));
          return { latestLedger: this.ledger, entries: found.flatMap((answer) => answer.entries) };
        }
        // Each entry names the key it answers, as a node's answer does.
        const answered = (entries: { val: unknown }[]) =>
          ({ latestLedger: this.ledger, entries: entries.map((entry) => ({ liveUntilLedgerSeq: this.ledger + 100_000, ...entry, key })) });
        if (key.type === "contractData") {
          const contract = Address.fromScAddress(key.contractData.contract).toString();
          const data = key.contractData.key;
          if (data.type === "scvVec" && this.roles.has(contract)) {
            const [name, , nonce] = data.vec!;
            const which = String(scValToNative(name!));
            const pools = which === "Pools" ? [...this.group(contract).vault.pools] : [];
            const venues = which === "List" ? [...this.group(contract).vault.venues.keys()] : [];
            const found = which === "LastVersion" ? u32(this.group(contract).mandate.lastVersion)
              : venues.length ? xdr.ScVal.scvVec(venues.map(addr))
              : which === "NextRequest" && this.group(contract).vault.nextRequest > 1n ? u64(this.group(contract).vault.nextRequest)
              : which === "TotalShares" ? i128([...this.group(contract).vault.shares.values()].reduce((a, b) => a + b, 0n))
              : pools.length ? xdr.ScVal.scvVec(pools.map(addr))
              : which === "Nonce" && this.nonces.has(hexOf(nonce!)) ? bool(true) : null;
            return answered(found ? [{ val: { type: "contractData", contractData: { val: found } } }] : []);
          }
          const args = this.receivers.get(contract);
          if (args) {
            const [vault, asset, intent_id, member, recovery] = args;
            const instance = {
              executable: { type: "contractExecutableWasm", wasmHash: { toXdr: () => Buffer.from(GROUP_WASM_PINS["deposit-receiver"], "hex") } },
              storage: [{ key: xdr.ScVal.scvVec([sym("Config")]), val: struct({ vault: vault!, asset: asset!, intent_id: intent_id!, member: member!, recovery: recovery! }) }],
            };
            return answered([{ val: { type: "contractData", contractData: { val: { type: "scvContractInstance", instance } } } }]);
          }
        }
        return answered((await (forward("getLedgerEntries")(key) as Promise<{ entries: { val: unknown }[] }>)).entries);
      },
      getHealth: async () => ({ status: "healthy", oldestLedger: 1, latestLedger: this.ledger }),
      getEvents: async (request: { filters: { contractIds: string[] }[]; cursor?: string }) => ({
        events: this.events.filter((e) => !request.cursor && request.filters[0]!.contractIds.includes(e.contract)).map((e) => ({ ...e, contractId: { toString: () => e.contract } })),
        cursor: `${BigInt(this.ledger) << 32n}-0`, latestLedger: this.ledger,
      }),
    };
    return port as unknown as RpcPort;
  }

  /** Where the factory puts the account of this key data. */
  private factoryAccount(keyData: xdr.ScVal): string {
    const salt = createHash("sha256").update(Buffer.from(scValToNative(keyData) as Uint8Array)).digest();
    return contractIdFor(TESTNET_PASSPHRASE, this.paying!.factory, salt);
  }

  /** What an exit in kind pays: floor slices of cash and of each receipt named. */
  private slice(contract: string, args: readonly xdr.ScVal[]) {
    const v = this.group(contract).vault;
    const [member, shares, minBase, wanted, forfeit] = args.map((a) => scValToNative(a) as unknown) as [string, bigint, bigint, { receipt: string; amount: bigint }[], string[]];
    const total = [...v.shares.values()].reduce((a, b) => a + b, 0n);
    const held = [...v.venues.values()];
    if (v.debt > 0n || shares <= 0n || shares > (v.shares.get(member) ?? 0n)) return null;
    if (wanted.length + forfeit.length !== held.length) return null;
    const base = (v.idle * shares) / total;
    const paid = wanted.map((w) => {
      const h = held.find((x) => x.receipt === w.receipt);
      return h && !h.stuck && (h.held * shares) / total >= w.amount ? { h, amount: (h.held * shares) / total } : null;
    });
    if (base < minBase || paid.some((p) => !p)) return null;
    return { member, shares, base, paid: paid as { h: FixtureHolding; amount: bigint }[] };
  }

  private view(contract: string, fn: string, args: readonly xdr.ScVal[]): xdr.ScVal | typeof REFUSED | null {
    if (this.roles.get(contract) === "swap") return fn === "config" ? this.swapConfig : none();
    const p = this.paying;
    if (p && contract === p.router) {
      if (fn === "receipt") return none();
      if (fn !== "config") return null;
      const caps = xdr.ScVal.scvMap([...p.caps].sort(([a], [b]) => (a < b ? -1 : 1)).map(([t, cap]) => new xdr.ScMapEntry({ key: addr(t), val: i128(cap) })));
      return struct({ fee_to: addr(p.feeRecipient), factory: addr(p.factory), fee_caps: caps });
    }
    if (p && contract === p.factory) {
      if (fn === "config") return struct({ account_code: bytes(p.accountCode), verifier: addr(p.verifier) });
      return fn === "address_of" || fn === "create" ? addr(this.factoryAccount(args[0]!)) : null;
    }
    const token = this.receipts.get(contract);
    if (token) {
      const h = this.group(token.vault).vault.venues.get(token.venue)!;
      if (fn === "balance") return i128(h.held);
      if (fn === "symbol") return nativeToScVal(h.symbol);
      if (fn === "decimals") return u32(7);
      if (fn === "transfer") return h.stuck ? REFUSED : none();
    }
    const g = this.group(contract);
    const text = (i: number) => String(scValToNative(args[i]!));
    const m = g.mandate;
    if (fn === "active") {
      const a = m.active;
      return a ? struct({ params: a.params, hash: bytes(a.hash), epoch: u32(a.epoch), paused: bool(a.paused), agent_revoked: bool(a.revoked) }) : none();
    }
    if (fn === "proposal") return m.proposal ? struct({ params: m.proposal.params, hash: bytes(m.proposal.hash), proposer: addr(m.proposal.proposer) }) : none();
    if (fn === "approved") return bool(m.approved.has(`${hexOf(args[0]!)}:${text(1)}`));
    const v = g.vault;
    if (fn === "config") return struct({ mandate: addr(v.mandate), authority: addr(v.authority), asset: addr(v.asset) });
    if (fn === "venue_position") {
      const h = v.venues.get(text(0));
      return h ? struct({ receipt: addr(h.receipt), held: i128(h.held) }) : none();
    }
    if (fn === "redeem_in_kind") {
      const s = this.slice(contract, args);
      return s ? struct({ base: i128(s.base), receipts: xdr.ScVal.scvVec(s.paid.map((p) => struct({ receipt: addr(p.h.receipt), amount: i128(p.amount) }))) }) : REFUSED;
    }
    if (fn === "request") {
      const id = scValToNative(args[0]!) as bigint;
      const r = v.requests.get(id);
      return r ? struct({ id: u64(id), member: addr(r.member), shares: i128(r.shares), min_out: i128(r.minOut), deadline: u64(r.deadline), earmarked: i128(r.earmarked) }) : none();
    }
    // One share for one atom, which is all a payment's terms ask of it here.
    if (fn === "preview_deposit") return i128(scValToNative(args[0]!) as bigint);
    if (fn === "valuation") {
      if (v.unpriced) return REFUSED;
      const total = [...v.shares.values()].reduce((a, b) => a + b, 0n);
      return struct({ idle: i128(v.idle), positions: i128(v.position), debt: i128(0n), nav: i128(v.idle + v.position), total_shares: i128(total), reserved_exits: i128(0n), ledger: u32(this.ledger) });
    }
    if (fn === "shares") return i128(v.shares.get(text(0)) ?? 0n);
    if (fn === "locked") return i128(v.locked.get(text(0)) ?? 0n);
    if (fn === "position") return struct({ supply: i128(v.position), collateral: i128(0n), debt: i128(v.debt), foreign_debt: bool(false) });
    if (fn === "intent") return v.intents.get(hexOf(args[0]!))?.val ?? none();
    if (fn === "intent_live") {
      const found = v.intents.get(hexOf(args[0]!));
      return bool(!!found && !found.cancelled);
    }
    if (fn === "lease") {
      const l = g.lease;
      if (!l) return none();
      const p = l.params;
      return struct({
        id: u64(l.id), parent: none(), depth: u32(0), holder: addr(l.holder), mandate_hash: bytes(l.hash), epoch: u32(l.epoch), actions: u32(15),
        pools: xdr.ScVal.scvVec((fieldOf(p, "pools") as Extract<xdr.ScVal, { type: "scvVec" }>).vec!.map((r) => fieldOf(r, "pool"))),
        max_action: fieldOf(p, "max_action"), budget: fieldOf(p, "agent_budget"), reserved: i128(0n), spent: i128(0n),
        expires_at: fieldOf(p, "agent_expires_at"), revoked: bool(false),
      });
    }
    return null;
  }

  /** The authorization a recording simulation would ask for. */
  private required(call: { contract: string; fn: string; args: readonly xdr.ScVal[]; raw: xdr.InvokeContractArgs }): xdr.SorobanAuthorizationEntry[] {
    // Anyone may activate a mandate or pay a ready request.
    if (call.fn === "activate" || call.fn === "execute_redeem") return [];
    const signer = call.fn === "register_intent" ? String(scValToNative(fieldOf(call.args[0]!, "member")))
      : call.fn === "execute" ? String(scValToNative(fieldOf(call.args[0]!, "agent"))) : String(scValToNative(call.args[0]!));
    const node = (args: xdr.InvokeContractArgs, subs: xdr.SorobanAuthorizedInvocation[] = []) => new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(args), subInvocations: subs,
    });
    const subs = call.fn === "deposit" ? [node(new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(this.group(call.contract).vault.asset).toScAddress(), functionName: "transfer",
      args: [call.args[0]!, addr(call.contract), call.args[1]!],
    }))] : [];
    return [new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
        address: Address.fromString(signer).toScAddress(), nonce: BigInt(this.ledger++), signatureExpirationLedger: 0, signature: none(),
      })),
      rootInvocation: node(call.raw, subs),
    })];
  }

  private create(source: string, role: "mandate" | "authority" | "vault" | "deposit-receiver", wasmHash: string, create: xdr.CreateContractArgsV2) {
    const raw = (create.contractIdPreimage as unknown as { fromAddress: { salt: Buffer | { toBytes(): Uint8Array } } }).fromAddress.salt;
    const id = contractIdFor(TESTNET_PASSPHRASE, source, Buffer.from("toBytes" in raw ? raw.toBytes() : raw));
    this.roles.set(id, role);
    this.contracts.set(id, { wasmHash, rules: [], nextId: 0 });
    const args = create.constructorArgs;
    this.built.set(id, [...args]);
    if (role === "vault") {
      const g = this.group(id);
      const [mandate, authority, asset] = [0, 1, 2].map((i) => String(scValToNative(args[i]!)));
      Object.assign(g.vault, { mandate, authority, asset });
      this.groups.set(mandate!, g);
      this.groups.set(authority!, g);
    } else if (role === "deposit-receiver") {
      this.receivers.set(id, [...args]);
    }
  }

  /** The cash a lending pool holds of the asset: all that was lent to it. null when the holder is not such a pool. */
  private lent(asset: string, holder: string): bigint | null {
    for (const g of this.groups.values()) if (g.vault.asset === asset && g.vault.pools.has(holder)) return g.vault.position;
    return null;
  }

  private owed(g: Group, shares: bigint): bigint {
    const total = [...g.vault.shares.values()].reduce((a, b) => a + b, 0n);
    return (shares * (g.vault.idle + g.vault.position)) / total;
  }

  private applyCall(hash: string, call: { contract: string; fn: string; args: readonly xdr.ScVal[] }) {
    if (call.contract === this.paying?.factory && call.fn === "create") {
      const account = this.factoryAccount(call.args[0]!);
      const rule = { id: 0, name: "owner", verifier: this.paying.verifier, keyData: Buffer.from(scValToNative(call.args[0]!) as Uint8Array) };
      if (!this.contracts.has(account)) this.contracts.set(account, { wasmHash: this.paying.accountCode, rules: [rule], nextId: 1 });
      return;
    }
    const g = this.group(call.contract);
    const m = g.mandate;
    const v = g.vault;
    const text = (i: number) => String(scValToNative(call.args[i]!));
    switch (call.fn) {
      case "propose": {
        const params = call.args[1]!;
        m.proposal = { params, hash: createHash("sha256").update(params.toXdr()).digest("hex"), proposer: text(0) };
        m.lastVersion = Number(scValToNative(fieldOf(params, "version")));
        break;
      }
      case "approve": m.approved.add(`${hexOf(call.args[1]!)}:${text(0)}`); break;
      case "activate": m.active = { ...m.proposal!, epoch: (m.active?.epoch ?? 0) + 1, paused: false, revoked: false }; m.proposal = null; break;
      case "request_redeem": {
        const [shares, minOut, deadline] = [1, 2, 3].map((i) => scValToNative(call.args[i]!) as bigint);
        v.locked.set(text(0), (v.locked.get(text(0)) ?? 0n) + shares!);
        v.requests.set(v.nextRequest, { member: text(0), shares: shares!, minOut: minOut!, deadline: deadline!, earmarked: 0n });
        v.nextRequest++;
        break;
      }
      case "cancel_redeem": {
        const id = scValToNative(call.args[1]!) as bigint;
        const r = v.requests.get(id);
        if (!r) break;
        v.locked.set(r.member, v.locked.get(r.member)! - r.shares);
        v.requests.delete(id);
        break;
      }
      // What the request still lacks comes out of the pool and is set aside for it.
      case "unwind_for_exit": {
        const r = v.requests.get(scValToNative(call.args[1]!) as bigint)!;
        const lacking = this.owed(g, r.shares) - r.earmarked;
        v.position -= lacking;
        v.idle += lacking;
        r.earmarked += lacking;
        break;
      }
      case "execute_redeem": {
        const id = scValToNative(call.args[0]!) as bigint;
        const r = v.requests.get(id)!;
        const paid = this.owed(g, r.shares);
        if (paid > v.idle) throw new Error("FIXTURE has not the cash to pay");
        v.idle -= paid;
        v.shares.set(r.member, v.shares.get(r.member)! - r.shares);
        v.locked.set(r.member, v.locked.get(r.member)! - r.shares);
        v.requests.delete(id);
        this.returns.set(hash, i128(paid));
        break;
      }
      case "repay_debt": v.debt -= scValToNative(call.args[3]!) as bigint; break;
      case "redeem_in_kind": {
        const s = this.slice(call.contract, call.args);
        if (!s) throw new Error("FIXTURE refuses this exit");
        v.idle -= s.base;
        v.shares.set(s.member, v.shares.get(s.member)! - s.shares);
        for (const p of s.paid) p.h.held -= p.amount;
        break;
      }
      case "pause": m.active!.paused = true; m.proposal = null; break;
      case "revoke_agent": m.active!.revoked = true; break;
      case "deposit": {
        const member = text(0), amount = scValToNative(call.args[1]!) as bigint;
        v.idle += amount;
        v.shares.set(member, (v.shares.get(member) ?? 0n) + amount);
        this.events.push({
          id: `${this.ledger}-0`, contract: call.contract, ledger: this.ledger, txHash: hash, topic: [sym("deposited"), addr(member)],
          value: struct({ amount: i128(amount), shares: i128(amount) }),
        });
        break;
      }
      case "register_intent": v.intents.set(hexOf(fieldOf(call.args[0]!, "id")), { val: call.args[0]!, cancelled: false }); break;
      case "cancel_intent": v.intents.get(hexOf(call.args[1]!))!.cancelled = true; break;
      case "open_root": {
        g.lease = { id: 1n, holder: text(0), params: m.active!.params, hash: m.active!.hash, epoch: m.active!.epoch };
        this.returns.set(hash, u64(1n));
        break;
      }
      case "execute": {
        const amount = scValToNative(fieldOf(call.args[0]!, "amount")) as bigint;
        v.idle -= amount;
        v.position += amount;
        v.pools.add(String(scValToNative(fieldOf(call.args[0]!, "pool"))));
        this.nonces.add(hexOf(fieldOf(call.args[0]!, "nonce")));
        this.returns.set(hash, i128(amount));
        break;
      }
      default: throw new Error(`FIXTURE has no ${call.fn}`);
    }
  }
}
