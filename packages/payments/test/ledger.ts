/**
 * LOCAL_UNIT. A ledger that runs the payment router's documented behaviour (contracts/payment-router and
 * account-factory) on whatever call a transaction really carries: the tokens it moves, the receipt it keeps under the
 * acting account and the intent ID, and its refusals. It knows nothing of the engine's intents or expectations, so a
 * wrong expectation on the engine's side shows as a mismatch. Signatures are not verified.
 */
import { createHash } from "node:crypto";
import { nativeToScVal, scValToNative, xdr, type Transaction, Address } from "@stellar/stellar-sdk";
import { credentialsOf, type RpcPort } from "@sync-stellar/chain-stellar";
import { requireAsset, USDC, XLM } from "@sync-stellar/registry";
import { contractIdFor } from "@sync-stellar/sponsor";
import { TESTNET_PASSPHRASE } from "@sync-stellar/domain";
import { FACTORY, FEE_TO, ROUTER } from "./fixtures.ts";
import { GatedRpc } from "./gated-rpc.ts";

export interface Moved { readonly token: string; readonly from: string; readonly to: string; readonly atoms: string }
export interface Ran { readonly status: "SUCCESS" | "FAILED"; readonly ledger: number; readonly transfers: readonly Moved[]; readonly shares: string | null }
export interface Receipt { readonly request: string; readonly ledger: number; readonly sharesAtoms: string; readonly txHash: string }

const TOKENS = [requireAsset(USDC.id).contract, requireAsset(XLM.id).contract];
interface Fee { token: string; amount: bigint; expires_ledger: number; id: Uint8Array }
interface Deposit { vault: string; asset: string; amount: bigint; min_shares: bigint }

export class FixtureLedger extends GatedRpc {
  readonly ran = new Map<string, Ran>();
  readonly receipts = new Map<string, Receipt>();
  private readonly nonces = new Set<string>();
  private count = 0;
  /** What the vault fixture mints for a deposit of at least the minimum. */
  sharesMinted: (minimum: bigint) => bigint = (minimum) => minimum;

  /** The router itself. Throws where the contract would, and then nothing has happened. */
  private execute(contract: string, fn: string, args: xdr.ScVal[], auth: readonly xdr.SorobanAuthorizationEntry[], txHash: string): Ran {
    if (contract !== ROUTER) throw new Error("FIXTURE no such contract");
    const plain = args.map((a) => scValToNative(a) as unknown);
    const fee = plain.at(-1) as Fee;
    const moves: Moved[] = [];
    const move = (token: string, from: string, to: string, atoms: bigint) => {
      if (!TOKENS.includes(token) || atoms <= 0n || from === to || to === ROUTER || to === FACTORY) throw new Error("FIXTURE refused transfer");
      moves.push({ token, from, to, atoms: String(atoms) });
    };
    let actor: string, signers: string[], shares: bigint | null = null;
    const intoVault = (member: string, d: Deposit) => {
      move(d.asset, member, d.vault, d.amount);
      shares = this.sharesMinted(d.min_shares);
      if (shares < d.min_shares) throw new Error("FIXTURE below minimum shares");
    };
    if (fn === "pay" || fn === "create_and_pay") {
      const [first, token, to, amount] = plain as [unknown, string, string, bigint];
      actor = fn === "pay" ? first as string
        : contractIdFor(TESTNET_PASSPHRASE, FACTORY, createHash("sha256").update(first as Uint8Array).digest());
      signers = [actor];
      move(token, actor, to, amount);
    } else if (fn === "deposit") {
      const [member, deposit] = plain as [string, Deposit];
      actor = member;
      signers = [member];
      intoVault(member, deposit);
    } else if (fn === "fund_and_deposit") {
      const [payer, member, deposit] = plain as [string, string, Deposit];
      actor = payer;
      signers = [payer, member];
      move(deposit.asset, payer, member, deposit.amount);
      intoVault(member, deposit);
    } else throw new Error("FIXTURE no such function");
    if (this.ledger > fee.expires_ledger) throw new Error("FIXTURE Expired");
    const key = `${actor}:${Buffer.from(fee.id).toString("hex")}`;
    if (this.receipts.has(key)) throw new Error("FIXTURE Used");
    move(fee.token, actor, FEE_TO, fee.amount);
    const used = signers.map((signer) => {
      const found = auth.map((e) => credentialsOf(e)!).find((c) => Address.fromScAddress(c.address).toString() === signer);
      if (!found || found.signature.type === "scvVoid") throw new Error("FIXTURE unauthorised");
      if (this.ledger > found.signatureExpirationLedger) throw new Error("FIXTURE signature expired");
      const nonce = `${signer}:${found.nonce}`;
      if (this.nonces.has(nonce)) throw new Error("FIXTURE nonce used");
      return nonce;
    });
    // Everything checked: the nonces and the receipt are written only with the effects.
    for (const nonce of used) this.nonces.add(nonce);
    const request = createHash("sha256").update(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol({ create_and_pay: "create", fund_and_deposit: "fund" }[fn as "create_and_pay"] ?? fn), ...args]).toXdr()).digest("hex");
    this.receipts.set(key, { request, ledger: this.ledger, sharesAtoms: String(shares ?? 0n), txHash });
    return { status: "SUCCESS", ledger: this.ledger, transfers: moves, shares: shares === null ? null : String(shares) };
  }

  private run(contract: string, fn: string, args: xdr.ScVal[], auth: readonly xdr.SorobanAuthorizationEntry[], txHash: string): Ran {
    let result: Ran = { status: "FAILED", ledger: this.ledger, transfers: [], shares: null };
    if (this.outcome === "SUCCESS") {
      try { result = this.execute(contract, fn, args, auth, txHash); } catch { /* the transaction is on the ledger and failed */ }
    }
    this.ran.set(txHash, result);
    return result;
  }

  /** Somebody else sends the call an entry authorises, with the entries they hold: signed entries are not secret. */
  anyoneSubmits(signed: readonly string[]): Ran {
    const entries = signed.map((s) => xdr.SorobanAuthorizationEntry.fromXdr(s, "base64"));
    const root = entries[0]!.rootInvocation.function;
    if (root.type !== "sorobanAuthorizedFunctionTypeContractFn") throw new Error("FIXTURE not a contract call");
    const { contractAddress, functionName, args } = root.contractFn;
    return this.run(Address.fromScAddress(contractAddress).toString(), String(functionName), [...args], entries, createHash("sha256").update(`other ${this.count++}`).digest("hex"));
  }

  override asPort(): RpcPort {
    const port = super.asPort() as unknown as Record<"sendTransaction" | "getTransaction", (arg: never) => Promise<Record<string, unknown>>>;
    return {
      ...port,
      sendTransaction: async (tx: Transaction) => {
        const hash = Buffer.from(tx.hash()).toString("hex");
        try {
          return await port.sendTransaction(tx as never);
        } finally {
          if (this.included.has(hash) && !this.ran.has(hash)) {
            const operation = tx.operations[0] as { func: xdr.HostFunction; auth?: xdr.SorobanAuthorizationEntry[] };
            const call = operation.func.value as xdr.InvokeContractArgs;
            this.run(Address.fromScAddress(call.contractAddress).toString(), String(call.functionName), [...call.args], operation.auth ?? [], hash);
          }
        }
      },
      getTransaction: async (hash: string) => {
        const found = await port.getTransaction(hash as never);
        const ran = this.ran.get(hash);
        if (!ran || found.status === "NOT_FOUND") return found;
        const returnValue = ran.shares === null ? xdr.ScVal.scvVoid() : nativeToScVal(BigInt(ran.shares), { type: "i128" });
        return { ...found, status: ran.status, ledger: ran.ledger, returnValue };
      },
    } as unknown as RpcPort;
  }
}
