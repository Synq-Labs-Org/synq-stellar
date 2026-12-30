/**
 * LOCAL_UNIT. One fixture ledger for the whole payment server: the router fixture of packages/payments (it moves what a
 * sent call really says and keeps receipts), the account fixture of packages/identity, and the reads of the router, the
 * factory and the tokens. Recorded authorizations are built from the call's own arguments, never from the server's
 * description of it. Signatures are not verified. Nothing here is a network.
 */
import { createHash } from "node:crypto";
import { Address, Keypair, nativeToScVal, scValToNative, xdr, type Transaction } from "@stellar/stellar-sdk";
import { createChainClient, type Invocation, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { addressEntry } from "../../../packages/chain-stellar/test/fixtures.ts";
import { TESTNET_SMART_ACCOUNT } from "../../../packages/identity/src/index.ts";
import { accountLedger, type Spec } from "../../../packages/identity/test/account-ledger.ts";
import { contractAt, FACTORY, FEE_TO, ROUTER } from "../../../packages/payments/test/fixtures.ts";
import { FixtureLedger } from "../../../packages/payments/test/ledger.ts";
import { requireAsset, USDC, XLM } from "../../../packages/registry/src/index.ts";
import { contractIdFor } from "../../../packages/sponsor/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";

export { FACTORY, FEE_TO, ROUTER };
export const ROUTER_WASM = "aa".repeat(32);
export const FACTORY_WASM = "bb".repeat(32);
/** One group's three contracts, running what the pins name. */
export const GROUP = { mandate: contractAt("group mandate"), authority: contractAt("group authority"), vault: contractAt("group vault") };
export const GROUP_PINS = { mandate: "c1".repeat(32), authority: "c2".repeat(32), vault: "c3".repeat(32), "deposit-receiver": "c4".repeat(32) };
export const MANDATE_HASH = "d5".repeat(32);
export const TOKEN = { USDC: requireAsset(USDC.id).contract, XLM: requireAsset(XLM.id).contract };

const addressVal = (a: string) => nativeToScVal(Address.fromString(a));
const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
const map = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k]! })));
const created = (keyData: Uint8Array) => contractIdFor(TESTNET_PASSPHRASE, FACTORY, createHash("sha256").update(keyData).digest());
const instance = (wasmHash: string, storage: xdr.ScMapEntry[] = []) => ({
  type: "contractData", contractData: { val: {
    type: "scvContractInstance",
    instance: { executable: { type: "contractExecutableWasm", wasmHash: { toXdr: () => Buffer.from(wasmHash, "hex") } }, storage },
  } },
});
/** What each group contract keeps of the other two, which must name each other before anything is paid in. */
const kept = (role: keyof typeof GROUP): xdr.ScMapEntry[] => {
  const item = (name: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name)]), val });
  const asset = addressVal(TOKEN.USDC);
  if (role === "authority") return [item("Mandate", addressVal(GROUP.mandate)), item("Vault", addressVal(GROUP.vault))];
  return [item("Config", role === "mandate"
    ? map({ vault: addressVal(GROUP.vault), authority: addressVal(GROUP.authority), asset })
    : map({ mandate: addressVal(GROUP.mandate), authority: addressVal(GROUP.authority), asset }))];
};

export class PaymentLedger extends FixtureLedger {
  /** The member account whose rules the node serves. */
  spec: Spec = { rules: [] };
  /** Accounts the factory has created. */
  readonly accounts = new Set<string>();
  /** Funded classic accounts, each with a master key that is enough on its own. */
  readonly wallets = new Set<string>();
  /** Wallets whose master key has since been given no weight. */
  readonly powerless = new Set<string>();
  readonly balances = new Map<string, bigint>();
  private blind = false;
  /** While on, no transaction and no receipt can be looked up, as with a node that stopped answering after a send. */
  lookupDown(on: boolean): boolean {
    const before = this.blind;
    this.blind = on;
    return before;
  }
  /**
   * What the node says a call costs, when a test sets it: the record figure may depend on who is paid, and the figure
   * with signed entries may differ from the record one, as on the network.
   */
  cost: { record: (to: string) => string; enforce?: string } | null = null;
  /** What `address_of` answers, when it should differ from the factory's real rule. */
  addressOf: ((keyData: Uint8Array) => string) | null = null;
  funded(holder: string, usdc = 1_000_000_000n, xlm = 1_000_000_000n) {
    this.balances.set(`${TOKEN.USDC}:${holder}`, usdc);
    this.balances.set(`${TOKEN.XLM}:${holder}`, xlm);
  }

  private read(contract: string, fn: string, args: xdr.ScVal[]): xdr.ScVal {
    if (this.blind && fn === "receipt") throw new Error("FIXTURE node unreachable");
    if (contract === ROUTER && fn === "config") {
      return map({
        fee_to: addressVal(FEE_TO), factory: addressVal(FACTORY),
        fee_caps: xdr.ScVal.scvMap([[TOKEN.XLM, 50_000_000n], [TOKEN.USDC, 10_000_000n]].sort(([a], [b]) => (String(a) < String(b) ? -1 : 1))
          .map(([t, cap]) => new xdr.ScMapEntry({ key: addressVal(String(t)), val: i128(cap as bigint) }))),
      });
    }
    if (contract === ROUTER && fn === "receipt") {
      const [actor, id] = args.map((a) => scValToNative(a) as unknown) as [string, Uint8Array];
      const found = this.receipts.get(`${actor}:${Buffer.from(id).toString("hex")}`);
      return found
        ? map({ request: xdr.ScVal.scvBytes(Buffer.from(found.request, "hex")), ledger: xdr.ScVal.scvU32(found.ledger), shares: i128(BigInt(found.sharesAtoms)) })
        : xdr.ScVal.scvVoid();
    }
    if (contract === GROUP.vault && fn === "config") {
      return map({ mandate: addressVal(GROUP.mandate), authority: addressVal(GROUP.authority), asset: addressVal(TOKEN.USDC) });
    }
    if (contract === GROUP.mandate && fn === "active") {
      return map({ hash: xdr.ScVal.scvBytes(Buffer.from(MANDATE_HASH, "hex")), params: map({
        vault: addressVal(GROUP.vault), authority: addressVal(GROUP.authority), asset: addressVal(TOKEN.USDC),
        network_id: xdr.ScVal.scvBytes(createHash("sha256").update(TESTNET_PASSPHRASE).digest()),
      }) });
    }
    if (contract === GROUP.mandate && fn === "proposal") return xdr.ScVal.scvVoid();
    if (contract === GROUP.vault && fn === "valuation") {
      return map({ ledger: xdr.ScVal.scvU32(this.ledger), debt: i128(0n), total_shares: i128(1_000_000n) });
    }
    if (contract === GROUP.vault && fn === "preview_deposit") return i128(scValToNative(args[0]!) as bigint);
    if (contract === FACTORY && fn === "config") {
      return map({ account_code: xdr.ScVal.scvBytes(Buffer.from(TESTNET_SMART_ACCOUNT.accountWasmHash, "hex")), verifier: addressVal(TESTNET_SMART_ACCOUNT.webauthnVerifier) });
    }
    if (contract === FACTORY && fn === "address_of") {
      const data = scValToNative(args[0]!) as Uint8Array;
      return addressVal(this.addressOf?.(data) ?? created(data));
    }
    if (fn === "get_context_rules_count") return xdr.ScVal.scvU32(this.spec.rules.length);
    if (fn === "get_context_rule") {
      const rule = this.spec.rules.find((r) => r.id === scValToNative(args[0]!))!;
      const signers = (rule.signers ?? []).map((s) => "delegated" in s ? xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Delegated"), addressVal(s.delegated)])
        : xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("External"), addressVal(s.verifier ?? TESTNET_SMART_ACCOUNT.webauthnVerifier), xdr.ScVal.scvBytes(s.key)]));
      return map({
        context_type: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Default")]), name: xdr.ScVal.scvString("owner"), signers: xdr.ScVal.scvVec(signers),
        policies: xdr.ScVal.scvVec([]), valid_until: xdr.ScVal.scvVoid(),
      });
    }
    if (fn === "balance") return i128(this.balances.get(`${contract}:${scValToNative(args[0]!) as string}`) ?? 0n);
    throw new Error(`FIXTURE no such read ${fn}`);
  }

  private signedByOwner(entry: xdr.SorobanAuthorizationEntry): boolean {
    if (entry.credentials.type === "sorobanCredentialsSourceAccount") return true;
    const c = entry.credentials.value as xdr.SorobanAddressCredentials;
    const address = Address.fromScAddress(c.address).toString();
    // Passkey signatures are checked by the account contract, which this fixture does not run.
    if (!this.wallets.has(address)) return true;
    const [signature] = scValToNative(c.signature) as { public_key: Uint8Array; signature: Uint8Array }[];
    const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(new xdr.HashIdPreimageSorobanAuthorization({
      networkId: createHash("sha256").update(TESTNET_PASSPHRASE).digest(), nonce: c.nonce,
      signatureExpirationLedger: c.signatureExpirationLedger, invocation: entry.rootInvocation,
    }));
    return !!signature && Keypair.fromPublicKey(address).verify(createHash("sha256").update(preimage.toXdr()).digest(), Buffer.from(signature.signature))
      && Buffer.from(signature.public_key).equals(Keypair.fromPublicKey(address).rawPublicKey());
  }

  /** What a recording simulation would ask each signer to authorise for this call. */
  private recordedFor(fn: string, args: xdr.ScVal[]): xdr.SorobanAuthorizationEntry[] {
    const plain = args.map((a) => scValToNative(a) as unknown);
    const fee = plain.at(-1) as { token: string; amount: bigint };
    const transfer = (token: string, from: string, to: string, amount: bigint): Invocation =>
      ({ contract: token, fn: "transfer", args: [addressVal(from), addressVal(to), i128(amount)] });
    const root = (sub: Invocation[]): Invocation => ({ contract: ROUTER, fn, args, sub });
    if (fn === "pay" || fn === "create_and_pay") {
      const [first, token, to, amount] = plain as [unknown, string, string, bigint];
      const actor = fn === "pay" ? first as string : created(first as Uint8Array);
      return [addressEntry(actor, root([transfer(token, actor, to, amount), transfer(fee.token, actor, FEE_TO, fee.amount)]))];
    }
    if (fn === "deposit" || fn === "fund_and_deposit") {
      const funded = fn === "fund_and_deposit";
      const member = plain[funded ? 1 : 0] as string;
      const payer = plain[0] as string;
      const request = args[funded ? 2 : 1]!;
      if (request.type !== "scvMap") throw new Error("FIXTURE not a deposit");
      const field = (name: string) => request.map!.find((e) => String(e.key.value) === name)!.val;
      const [vault, asset, amount] = ["vault", "asset", "amount"].map((name) => scValToNative(field(name)) as unknown) as [string, string, bigint];
      const into: Invocation = {
        contract: vault, fn: "deposit",
        args: [addressVal(member), field("amount"), field("min_shares"), field("key"), field("mandate_hash"), field("deadline"), field("quote")],
        sub: [transfer(asset, member, vault, amount)],
      };
      const paid = transfer(fee.token, payer, FEE_TO, fee.amount);
      if (!funded) return [addressEntry(member, root([into, paid]))];
      return [addressEntry(payer, root([transfer(asset, payer, member, amount), paid])), addressEntry(member, root([into]))];
    }
    throw new Error(`FIXTURE cannot record ${fn}`);
  }

  override asPort(): RpcPort {
    const port = super.asPort() as unknown as Record<string, (...a: unknown[]) => Promise<Record<string, unknown>>>;
    const accounts = () => accountLedger(this.spec).client.rpc();
    return {
      ...port,
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        const out: unknown[] = [];
        const rest: xdr.LedgerKey[] = [];
        for (const key of keys) {
          if (key.type === "account") {
            for (const address of this.wallets) {
              const own = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrPublicKey() }));
              if (own.toXdr("base64") === key.toXdr("base64")) out.push({ key, val: { type: "account", account: { thresholds: { toXdr: () => Buffer.from([this.powerless.has(address) ? 0 : 1, 0, 0, 0]) } } } });
            }
            continue;
          }
          const address = key.type === "contractData" && key.contractData.key.type === "scvLedgerKeyContractInstance"
            ? Address.fromScAddress(key.contractData.contract).toString() : null;
          const group = Object.entries(GROUP).find(([, id]) => id === address)?.[0] as keyof typeof GROUP | undefined;
          const hash = group ? GROUP_PINS[group] : address === ROUTER ? ROUTER_WASM : address === FACTORY ? FACTORY_WASM
            : address && this.accounts.has(address) ? TESTNET_SMART_ACCOUNT.accountWasmHash : null;
          if (hash) out.push({ key, val: instance(hash, group ? kept(group) : []), liveUntilLedgerSeq: this.ledger + 1000 });
          else rest.push(key);
        }
        const found = rest.length ? (await (await accounts()).getLedgerEntries(...rest)).entries : [];
        return { entries: [...out, ...found], latestLedger: this.ledger };
      },
      simulateTransaction: async (tx: Transaction, resources: unknown, mode: string) => {
        if (tx.operations[0]?.type === "extendFootprintTtl") return port.simulateTransaction!(tx, resources, mode);
        const operation = tx.operations[0] as { func: xdr.HostFunction; auth?: xdr.SorobanAuthorizationEntry[] };
        const call = operation.func.value as xdr.InvokeContractArgs;
        const contract = Address.fromScAddress(call.contractAddress).toString();
        const fn = String(call.functionName);
        const reads = ["config", "receipt", "address_of", "balance", "get_context_rules_count", "get_context_rule", "active", "proposal", "valuation", "preview_deposit"];
        if (reads.includes(fn) && mode === undefined) {
          return { _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], minResourceFee: "1", transactionData: {}, result: { auth: [], retval: this.read(contract, fn, [...call.args]) } };
        }
        if (mode === "record" && contract === ROUTER) this.recorded = this.recordedFor(fn, [...call.args]);
        if (mode === "record" && contract === FACTORY) this.recorded = [];
        const answer = await port.simulateTransaction!(tx, resources, mode);
        // A node that runs signed entries refuses a wallet signature that is not the wallet's.
        if (mode === "enforce" && !(operation.auth ?? []).every((entry) => this.signedByOwner(entry))) {
          return { _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], error: "HostError: Error(Auth, InvalidAction)" };
        }
        if (contract !== ROUTER || !this.cost) return answer;
        const to = fn === "pay" || fn === "create_and_pay" ? String(scValToNative(call.args[2]!)) : "";
        return { ...answer, minResourceFee: mode === "enforce" ? this.cost.enforce ?? this.cost.record(to) : this.cost.record(to) };
      },
      sendTransaction: async (tx: Transaction) => {
        const operation = tx.operations[0] as { func: xdr.HostFunction };
        const call = operation.func.value as xdr.InvokeContractArgs;
        const contract = Address.fromScAddress(call.contractAddress).toString();
        const fn = String(call.functionName);
        const answer = await port.sendTransaction!(tx);
        // The factory's create, and the router's create_and_pay, bring the account into being.
        const hash = Buffer.from(tx.hash()).toString("hex");
        if (contract === FACTORY && fn === "create" && this.outcome === "SUCCESS") this.ran.set(hash, { status: "SUCCESS", ledger: this.ledger, transfers: [], shares: null });
        if (contract === FACTORY && fn === "create") this.accounts.add(created(scValToNative(call.args[0]!) as Uint8Array));
        if (fn === "create_and_pay" && this.ran.get(hash)?.status === "SUCCESS") this.accounts.add(created(scValToNative(call.args[0]!) as Uint8Array));
        return answer;
      },
      getTransaction: async (hash: string) => {
        if (this.blind) throw new Error("FIXTURE node unreachable");
        const found = await port.getTransaction!(hash);
        const ran = this.ran.get(hash);
        if (!ran) return found;
        const events = ran.transfers.map((t) => new xdr.ContractEvent({
          ext: xdr.ExtensionPoint.v0(), contractId: Address.fromString(t.token).toScAddress().value as never, type: xdr.ContractEventType.contract,
          body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({
            topics: [xdr.ScVal.scvSymbol("transfer"), addressVal(t.from), addressVal(t.to)], data: i128(BigInt(t.atoms)),
          })),
        }));
        return { ...found, createdAt: Math.floor(Date.now() / 1000), events: { contractEventsXdr: [events] } };
      },
      getEvents: async (request: { startLedger: number; filters: { topics: string[][] }[] }) => {
        const [, , actor, id] = request.filters[0]!.topics[0]!;
        const who = scValToNative(xdr.ScVal.fromXdr(actor!, "base64")) as string;
        const key = `${who}:${Buffer.from(scValToNative(xdr.ScVal.fromXdr(id!, "base64")) as Uint8Array).toString("hex")}`;
        const found = this.receipts.get(key);
        return { events: found ? [{ txHash: found.txHash }] : [] };
      },
    } as unknown as RpcPort;
  }

  override client() {
    return createChainClient({ rpcUrl: "https://fixture.invalid", server: this.asPort() });
  }
}
