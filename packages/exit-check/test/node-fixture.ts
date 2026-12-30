/**
 * TEST ONLY: LOCAL_UNIT. A node that answers what a rehearsal asks, from plain state. It runs no contract code: what the
 * vault would refuse is what a test says it refuses. Sending through it throws and is counted.
 */
import { Address, nativeToScVal, scValToNative, SorobanDataBuilder, StrKey, Transaction, xdr } from "@stellar/stellar-sdk";
import { createChainClient, type RpcPort } from "@sync-stellar/chain-stellar";
import type { AssetGroup } from "@sync-stellar/asset-groups";
import { keyData, type PasskeyRef } from "@sync-stellar/identity";

export const contractId = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
export const keyAccount = (n: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
export const VERIFIER = contractId(200);
export const PAYER = keyAccount(201);
export const VAULT_CODE = "a3".repeat(32);

export function group(n = 1): AssetGroup {
  return {
    groupId: `00000000-0000-4000-8000-00000000000${n}`, chainGroupId: "11".repeat(32), mode: "MIXED", interfaceVersion: 1, registryVersion: 1,
    usdc: contractId(10), xlm: contractId(11), founders: [], pricedAllowed: false,
    addresses: { mandate: contractId(20 + n), authority: contractId(30 + n), vault: contractId(40 + n) },
    hashes: { mandate: "a1".repeat(32), authority: "a2".repeat(32), vault: VAULT_CODE }, ready: true,
  };
}

export const passkey = (n: number): PasskeyRef => ({ credentialId: Buffer.alloc(16, n).toString("base64url"), publicKey: Buffer.alloc(65, n) });

export interface Holder { shares: bigint; locked?: bigint; pays?: [bigint, bigint]; refuses?: number; fee?: bigint; restore?: boolean; strangeAuth?: boolean }

const u32 = (n: number) => xdr.ScVal.scvU32(n);
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k]! })));

export class FixtureNode {
  ledger = 1000;
  readonly vaults = new Map<string, Map<string, Holder>>();
  /** The passkey on each account's one rule. */
  readonly rules = new Map<string, PasskeyRef | null>();
  readonly lifetimes = new Map<string, number>();
  codeHash = VAULT_CODE;
  payerBalance = 1_000_000_000n;
  /** Every call, as `fn` or `method`. */
  readonly seen: string[] = [];
  readonly simulated: Transaction[] = [];
  sends = 0;
  /** From this many calls on, the node does not answer. */
  downAfter: number | null = null;
  /** A test's hook before each answer: move the ledger, change state, stall. */
  before: (what: string, call: { contract: string; fn: string; account: string | null } | null) => void | Promise<void> = () => {};

  holders(vault: string): Map<string, Holder> {
    let found = this.vaults.get(vault);
    if (!found) this.vaults.set(vault, found = new Map());
    return found;
  }
  add(g: AssetGroup, account: string, holder: Holder, key: PasskeyRef | null = null): void {
    this.holders(g.addresses.vault).set(account, holder);
    this.rules.set(account, key);
  }

  client() {
    return createChainClient({ rpcUrl: "https://fixture.invalid", server: this.port() });
  }

  private async answer(what: string, call: { contract: string; fn: string; account: string | null } | null): Promise<void> {
    await this.before(what, call);
    this.seen.push(what);
    if (this.downAfter !== null && this.seen.length > this.downAfter) throw Object.assign(new Error("fetch failed"), { code: "ECONNREFUSED" });
  }

  private port(): RpcPort {
    const reply = (retval: xdr.ScVal, auth: xdr.SorobanAuthorizationEntry[] = [], fee = 300_000n) => ({
      _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], minResourceFee: String(fee),
      transactionData: new SorobanDataBuilder(), result: { auth, retval },
    });
    const failed = (code: number) => ({ _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], error: `HostError: Error(Contract, #${code})\n` });
    const port = {
      getNetwork: async () => ({ passphrase: "Test SDF Network ; September 2015", protocolVersion: "23" }),
      getHealth: async () => ({ status: "healthy", latestLedger: this.ledger, latestLedgerCloseTime: 1 }),
      getLatestLedger: async () => ({ sequence: this.ledger, closeTime: "1" }),
      getAccount: async () => { throw new Error("FIXTURE a rehearsal asks for no account"); },
      sendTransaction: async () => { this.sends++; throw new Error("FIXTURE nothing may be sent"); },
      getTransaction: async () => { throw new Error("FIXTURE a rehearsal asks for no transaction"); },
      getEvents: async () => { throw new Error("FIXTURE a rehearsal asks for no events"); },
      getLedgerEntries: async (key: xdr.LedgerKey) => {
        const contract = Address.fromScAddress((key as Extract<xdr.LedgerKey, { type: "contractData" }>).contractData.contract).toString();
        await this.answer("getLedgerEntries", { contract, fn: "instance", account: null });
        const instance = { executable: { type: "contractExecutableWasm", wasmHash: { toXdr: () => Buffer.from(this.codeHash, "hex") } }, storage: null };
        return {
          latestLedger: this.ledger,
          entries: [{ val: { type: "contractData", contractData: { val: { type: "scvContractInstance", instance } } }, liveUntilLedgerSeq: this.lifetimes.get(contract) ?? this.ledger + 1_000_000 }],
        };
      },
      simulateTransaction: async (tx: Transaction) => {
        this.simulated.push(tx);
        const op = tx.operations[0] as unknown as { func: Extract<xdr.HostFunction, { type: "hostFunctionTypeInvokeContract" }> };
        const call = op.func.invokeContract;
        const contract = Address.fromScAddress(call.contractAddress).toString();
        const fn = call.functionName.toString();
        const account = call.args[0] && call.args[0].type === "scvAddress" ? String(scValToNative(call.args[0])) : null;
        await this.answer(fn, { contract, fn, account });
        const vault = this.vaults.get(contract);
        if (fn === "balance") return reply(i128(this.payerBalance));
        if (fn === "get_context_rules_count") return reply(u32(this.rules.get(contract) ? 1 : 0));
        if (fn === "get_context_rule") {
          const key = this.rules.get(contract)!;
          return reply(struct({
            id: u32(0), name: xdr.ScVal.scvString("owner"), context_type: xdr.ScVal.scvVec([sym("Default")]),
            signers: xdr.ScVal.scvVec([xdr.ScVal.scvVec([sym("External"), Address.fromString(VERIFIER).toScVal(), xdr.ScVal.scvBytes(keyData(key))])]),
            policies: xdr.ScVal.scvVec([]), valid_until: xdr.ScVal.scvVoid(),
          }));
        }
        const holder = account ? vault?.get(account) : undefined;
        if (fn === "holders") return reply(xdr.ScVal.scvVec([...(vault ?? [])].filter(([, h]) => h.shares > 0n).map(([a]) => Address.fromString(a).toScVal())));
        if (fn === "shares") return reply(i128(holder?.shares ?? 0n));
        if (fn === "locked") return reply(i128(holder?.locked ?? 0n));
        if (fn !== "redeem_in_kind") throw new Error(`FIXTURE has no ${fn}`);
        if (holder!.refuses !== undefined) return failed(holder!.refuses);
        const pays = holder!.pays ?? [holder!.shares - (holder!.locked ?? 0n), 0n];
        const auth = new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
            address: Address.fromString(account!).toScAddress(), nonce: 1n, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
          })),
          rootInvocation: new xdr.SorobanAuthorizedInvocation({
            function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(holder!.strangeAuth
              ? new xdr.InvokeContractArgs({ contractAddress: call.contractAddress, functionName: "approve", args: call.args }) : call),
            subInvocations: [],
          }),
        });
        const result = reply(xdr.ScVal.scvVec([i128(pays[0]), i128(pays[1])]), [auth], holder!.fee);
        return holder!.restore ? { ...result, restorePreamble: { minResourceFee: "1", transactionData: new SorobanDataBuilder() } } : result;
      },
    };
    return port as unknown as RpcPort;
  }
}
