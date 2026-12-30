/**
 * What the network holds about a classic account, and the one transaction a wallet payment is. Every figure is in
 * stroops, seven decimals, for XLM, USDC and EURC alike.
 */
import { Account, Address, Asset, Keypair, nativeToScVal, Operation, rpc, TransactionBuilder, xdr, type Transaction } from "@stellar/stellar-sdk";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { EURC, requireAsset, USDC, XLM } from "@sync-stellar/registry";

/** Half an XLM: what the network keeps back per account and per entry of its own. */
export const BASE_RESERVE_STROOPS = 5_000_000n;
/** A new account holds two base reserves before it holds anything. */
export const MINIMUM_NEW_ACCOUNT_STROOPS = 2n * BASE_RESERVE_STROOPS;
/** The most bid for a classic payment; the network charges its going rate. */
export const CLASSIC_FEE_STROOPS = 10_000n;
/** A transfer into a contract account costs what the network simulates, and never more than this. */
export const MAX_TRANSFER_FEE_STROOPS = 5_000_000n;
export const SEND_WINDOW_SECONDS = 300;
/** SEP-29: an account that asks for a memo says so in its own data, and a payment without one may be lost. */
const MEMO_REQUIRED = "config.memo_required";

export type SendAsset = "XLM" | "USDC" | "EURC";
const SEND_ASSETS = { XLM, USDC, EURC } as const;
/** XLM and USDC are read from the list payments use; EURC is not on it, because the router does not move it. */
export const assetOf = (symbol: SendAsset) => (symbol === "EURC" ? EURC : requireAsset(SEND_ASSETS[symbol].id));
const classicAsset = (symbol: SendAsset) => (symbol === "XLM" ? Asset.native() : new Asset(symbol, SEND_ASSETS[symbol].issuer!));

export interface ClassicAccount {
  readonly sequence: bigint;
  readonly reserveStroops: bigint;
  /** The balance less the reserve and what open offers to sell have promised. Never below zero. */
  readonly spendableXlm: bigint;
  /** Whether the account's own key is enough to make a payment. */
  readonly keyCanPay: boolean;
}

const accountKey = (address: string) => xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrPublicKey() }));
const lineKey = (address: string, symbol: "USDC" | "EURC") => xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({
  accountId: Keypair.fromPublicKey(address).xdrPublicKey(), asset: classicAsset(symbol).toTrustLineXDRObject(),
}));
const memoKey = (address: string) => xdr.LedgerKey.data(new xdr.LedgerKeyData({ accountId: Keypair.fromPublicKey(address).xdrPublicKey(), dataName: MEMO_REQUIRED }));

export function walletChain(client: ChainClient) {
  const server = async () => (await client.rpc()) as rpc.Server;

  async function entry(key: xdr.LedgerKey): Promise<xdr.LedgerEntryData | null> {
    const answer = await (await server()).getLedgerEntries(key);
    if (!Number.isInteger(answer?.latestLedger) || !Array.isArray(answer.entries)) throw new Refusal("READ_UNAVAILABLE");
    return answer.entries[0]?.val ?? null;
  }

  async function account(address: string): Promise<ClassicAccount | null> {
    const found = await entry(accountKey(address));
    if (!found) return null;
    if (found.type !== "account") throw new Refusal("READ_UNAVAILABLE");
    const a = found.account;
    const v1 = a.ext.type === "v0" ? null : a.ext.v1;
    const sponsorship = v1 && v1.ext.type !== "v0" ? v1.ext.v2 : null;
    const reserve = BigInt(2 + a.numSubEntries + (sponsorship?.numSponsoring ?? 0) - (sponsorship?.numSponsored ?? 0)) * BASE_RESERVE_STROOPS;
    const free = BigInt(a.balance) - reserve - BigInt(v1?.liabilities.selling ?? 0);
    // The master key's weight, then the low, medium and high thresholds. A payment needs the medium one.
    const [master, , medium] = a.thresholds.value;
    return {
      sequence: BigInt(a.seqNum), reserveStroops: reserve, spendableXlm: free > 0n ? free : 0n,
      keyCanPay: master! > 0 && master! >= medium!,
    };
  }

  /** Null without a trustline, or with one the issuer has not authorised. `room` is what it can still receive. */
  async function trustline(address: string, symbol: "USDC" | "EURC"): Promise<{ spendable: bigint; room: bigint } | null> {
    const found = await entry(lineKey(address, symbol));
    if (!found || found.type !== "trustline") return null;
    const line = found.trustLine;
    if ((line.flags & 1) === 0) return null;
    const v1 = line.ext.type === "v0" ? null : line.ext.v1;
    const balance = BigInt(line.balance);
    const spendable = balance - BigInt(v1?.liabilities.selling ?? 0);
    return { spendable: spendable > 0n ? spendable : 0n, room: BigInt(line.limit) - balance - BigInt(v1?.liabilities.buying ?? 0) };
  }

  const memoRequired = async (address: string): Promise<boolean> => {
    const found = await entry(memoKey(address));
    return found?.type === "data" && Buffer.from(found.data.dataValue.value).toString() === "1";
  };

  /** The ledger's own clock: what a time bound is written against. */
  async function now(): Promise<number> {
    const latest = await (await server()).getLatestLedger();
    const closed = Number(latest?.closeTime);
    if (!Number.isSafeInteger(closed)) throw new Refusal("READ_UNAVAILABLE");
    return closed;
  }

  /**
   * The unsigned transaction: one operation, no memo, a time bound, the wallet paying its own fee. Into a contract
   * account it is the token's transfer with the wallet as the only authority, which its own signature gives.
   */
  async function build(input: {
    source: string; sequence: bigint; destination: string; asset: SendAsset; atoms: bigint; operation: "PAYMENT" | "CREATE_ACCOUNT" | "TRANSFER";
    minTime: number; maxTime: number;
  }): Promise<Transaction> {
    const amount = `${input.atoms / 10_000_000n}.${String(input.atoms % 10_000_000n).padStart(7, "0")}`;
    const operation = input.operation === "CREATE_ACCOUNT" ? Operation.createAccount({ destination: input.destination, startingBalance: amount })
      : input.operation === "PAYMENT" ? Operation.payment({ destination: input.destination, asset: classicAsset(input.asset), amount })
        : Operation.invokeContractFunction({
          contract: assetOf(input.asset).contract, function: "transfer",
          args: [Address.fromString(input.source).toScVal(), Address.fromString(input.destination).toScVal(), nativeToScVal(input.atoms, { type: "i128" })],
        });
    const tx = new TransactionBuilder(new Account(input.source, input.sequence.toString()), {
      fee: CLASSIC_FEE_STROOPS.toString(), networkPassphrase: client.network.passphrase, timebounds: { minTime: input.minTime, maxTime: input.maxTime },
    }).addOperation(operation).build();
    if (input.operation !== "TRANSFER") return tx;

    const node = await server();
    const simulation = await node.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(simulation) || "restorePreamble" in simulation) throw new Refusal("PAYMENT_REFUSED");
    const assembled = rpc.assembleTransaction(tx, simulation).build();
    // The simulation may ask for no authority but the wallet's, on its own signature, and for nothing under the transfer.
    const auth = (assembled.operations[0] as { auth?: xdr.SorobanAuthorizationEntry[] }).auth ?? [];
    if (auth.some((a) => a.credentials.type !== "sorobanCredentialsSourceAccount" || a.rootInvocation.subInvocations.length > 0) || auth.length > 1) {
      throw new Refusal("PAYMENT_REFUSED");
    }
    if (BigInt(assembled.fee) > MAX_TRANSFER_FEE_STROOPS) throw new Refusal("FEE_ABOVE_MAXIMUM");
    return assembled;
  }

  /**
   * The transaction a wallet signed, only if it is byte for byte the one built, with one good signature by its source
   * and nothing else.
   */
  function signed(unsignedXdr: string, signedXdr: string): Transaction {
    const refuse = (field: string) => new Refusal("SIGNATURE_INVALID", { field });
    let tx: Transaction, asked: Transaction;
    try {
      const parsed = TransactionBuilder.fromXdr(signedXdr, client.network.passphrase);
      if (!("source" in parsed)) throw refuse("TRANSACTION");
      tx = parsed;
      asked = TransactionBuilder.fromXdr(unsignedXdr, client.network.passphrase) as Transaction;
    } catch {
      throw refuse("TRANSACTION");
    }
    // The hash covers the network, the source, the sequence, the fee, the bounds, the memo and every operation.
    if (!Buffer.from(tx.hash()).equals(Buffer.from(asked.hash()))) throw refuse("TRANSACTION");
    const key = Keypair.fromPublicKey(asked.source);
    const [only, ...more] = tx.signatures;
    if (!only || more.length || !key.verify(tx.hash(), only.signature)) throw refuse("WALLET");
    return tx;
  }

  return { server, account, trustline, memoRequired, now, build, signed };
}
export type WalletChain = ReturnType<typeof walletChain>;
