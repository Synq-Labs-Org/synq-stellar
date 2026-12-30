/**
 * The account of a one-time address. It has no XLM of its own: a relayer account creates it and carries its reserves,
 * and gets them back when it is closed. Both sign each of these transactions, so whoever signs for the one-time address
 * rebuilds the transaction from what it expects and signs only if the hash is the same.
 *
 * The sponsor could end its sponsorship while the account holds XLM; the reserve (1 XLM, 0.5 more for each trustline
 * or data entry) would then be taken from that XLM until the account is closed.
 */
import { Account, Asset, Keypair, Operation, StrKey, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { refuse } from "./refuse.ts";

/** Names the group vault this address joined, so the money can be found from the seed alone. */
export const VAULT_ENTRY = "sync.vault";
const FEE_PER_OPERATION = 100;
const MAX_FEE_PER_OPERATION = 10_000;
const MAX_SECONDS = 600;

export interface AccountPlan {
  readonly account: string;
  /** Classic tokens the address must be able to hold. */
  readonly trustlines: readonly Asset[];
  /** The group vault this address is for. Absent for lending. */
  readonly vault?: string | undefined;
}
export type AccountChange = "open" | "close";

export function accountOperations(change: AccountChange, plan: AccountPlan, relayer: string): xdr.Operation[] {
  const { account, trustlines, vault } = plan;
  if (!StrKey.isValidEd25519PublicKey(account) || !StrKey.isValidEd25519PublicKey(relayer) || account === relayer) refuse("account");
  if (vault !== undefined && !StrKey.isValidContract(vault)) refuse("vault");
  const source = account;
  if (change === "open") {
    return [
      Operation.beginSponsoringFutureReserves({ source: relayer, sponsoredId: account }),
      Operation.createAccount({ source: relayer, destination: account, startingBalance: "0" }),
      ...trustlines.map((asset) => Operation.changeTrust({ source, asset })),
      ...(vault ? [Operation.manageData({ source, name: VAULT_ENTRY, value: Buffer.from(StrKey.decodeContract(vault)) })] : []),
      Operation.endSponsoringFutureReserves({ source }),
    ];
  }
  return [
    ...trustlines.map((asset) => Operation.changeTrust({ source, asset, limit: "0" })),
    ...(vault ? [Operation.manageData({ source, name: VAULT_ENTRY, value: null })] : []),
    // Merging sends every XLM left to the destination, so it is only built for an empty address.
    Operation.accountMerge({ source, destination: relayer }),
  ];
}

interface Frame { relayer: string; sequence: string; minTime: number; maxTime: number; fee: number; passphrase: string }
function build(change: AccountChange, plan: AccountPlan, f: Frame): Transaction {
  const builder = new TransactionBuilder(new Account(f.relayer, f.sequence), {
    fee: String(f.fee), networkPassphrase: f.passphrase, timebounds: { minTime: f.minTime, maxTime: f.maxTime },
  });
  for (const op of accountOperations(change, plan, f.relayer)) builder.addOperation(op);
  return builder.build();
}

/** `source` is the relayer's account as it stands; `now` is the ledger's close time. */
export function buildAccountTransaction(
  change: AccountChange, plan: AccountPlan, source: { address: string; sequence: string }, now: number, passphrase: string,
): Transaction {
  return build(change, plan, { relayer: source.address, sequence: source.sequence, minTime: 0, maxTime: now + 120, fee: FEE_PER_OPERATION, passphrase });
}

/**
 * Signs with the one-time key only a transaction that is exactly the change expected. A close is signed only when the
 * caller has just read that the address holds nothing.
 */
export function cosignAccountTransaction(
  tx: Transaction, change: AccountChange, plan: AccountPlan, key: Keypair,
  seen: { now: number; passphrase: string; relayer: string; holdsNothing?: boolean },
): void {
  if (key.publicKey() !== plan.account) refuse("account");
  if (change === "close" && seen.holdsNothing !== true) refuse("balance", "the address still holds money");
  const count = accountOperations(change, plan, seen.relayer).length;
  const fee = Number(tx.fee) / count;
  const maxTime = Number(tx.timeBounds?.maxTime ?? 0);
  if (tx.source !== seen.relayer || !Number.isInteger(fee) || fee > MAX_FEE_PER_OPERATION) refuse("transaction");
  if (!(maxTime > seen.now && maxTime <= seen.now + MAX_SECONDS)) refuse("transaction", "expiry");
  const mine = build(change, plan, {
    relayer: seen.relayer, sequence: (BigInt(tx.sequence) - 1n).toString(), minTime: Number(tx.timeBounds!.minTime), maxTime, fee, passphrase: seen.passphrase,
  });
  if (!Buffer.from(mine.hash()).equals(Buffer.from(tx.hash()))) refuse("transaction", "not the expected operations");
  tx.sign(key);
}
