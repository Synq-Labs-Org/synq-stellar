/**
 * A transaction built by someone else (the hosted DeFindex SDK returns XDR) is untrusted input. It is signed only
 * if, decoded, it is exactly the one call we asked for. The envelope carries no network id, so the network is
 * checked where the provider declares it, and any signature is made over our own passphrase.
 */
import { Address, TransactionBuilder, nativeToScVal, type Transaction, type xdr } from "@stellar/stellar-sdk";
import { assertExactAuth, toWire, type WireAuth } from "@sync-stellar/chain-stellar";
import { Refusal, TESTNET_PASSPHRASE } from "@sync-stellar/domain";

export interface HostedResponse {
  readonly xdr: string;
  /** The network the provider says it built for. */
  readonly networkPassphrase: string;
}

export interface Requested {
  /** Our account: the transaction source and the only signer. */
  readonly source: string;
  readonly contract: string;
  readonly fn: "deposit" | "withdraw";
  readonly args: readonly xdr.ScVal[];
  /** The exact authorization trees; see `expectedAuth`. */
  readonly auth: readonly WireAuth[];
  readonly maxFee: bigint;
  /** Unix seconds; the transaction must expire after `now` and no later than `now + maxTtlSecs`. */
  readonly now: bigint;
  readonly maxTtlSecs: bigint;
}

const address = (a: string): xdr.ScVal => Address.fromString(a).toScVal();
const i128s = (values: readonly bigint[]): xdr.ScVal =>
  nativeToScVal(values.map((v) => nativeToScVal(v, { type: "i128" })));

export const depositArgs = (amount: bigint, from: string, invest = true): xdr.ScVal[] =>
  [i128s([amount]), i128s([amount]), address(from), nativeToScVal(invest)];
export const withdrawArgs = (shares: bigint, minOut: bigint, from: string): xdr.ScVal[] =>
  [nativeToScVal(shares, { type: "i128" }), i128s([minOut]), address(from)];

/** The tree a direct call by `source` needs: a deposit moves `asset`, a withdrawal moves nothing of ours. */
export function expectedAuth(
  source: string, contract: string, fn: "deposit" | "withdraw", args: readonly xdr.ScVal[],
  transfer: { readonly asset: string; readonly amount: bigint } | null,
): WireAuth[] {
  const sub = transfer === null ? [] : [{
    contract: transfer.asset, fn: "transfer",
    args: [address(source), address(contract), nativeToScVal(transfer.amount, { type: "i128" })],
  }];
  return [{ address: source, invocation: toWire({ contract, fn, args, sub }) }];
}

const refuse = (code: string, detail: Record<string, string> = {}): never => {
  throw new Refusal(code, detail);
};

/** Returns the decoded transaction, safe to sign, or throws. Nothing is signed or sent here. */
export function checkHostedTransaction(response: HostedResponse, want: Requested): Transaction {
  if (response.networkPassphrase !== TESTNET_PASSPHRASE) refuse("HOSTED_NETWORK_MISMATCH");
  let parsed: ReturnType<typeof TransactionBuilder.fromXDR>;
  try {
    parsed = TransactionBuilder.fromXDR(response.xdr, TESTNET_PASSPHRASE);
  } catch {
    return refuse("HOSTED_UNDECODABLE");
  }
  if (!("source" in parsed)) return refuse("HOSTED_FEE_BUMP");
  const tx = parsed;
  if (tx.source !== want.source) refuse("HOSTED_SOURCE_MISMATCH");
  if (tx.signatures.length !== 0) refuse("HOSTED_ALREADY_SIGNED");
  if (tx.memo.type !== "none") refuse("HOSTED_UNEXPECTED_MEMO");
  if (BigInt(tx.fee) > want.maxFee) refuse("HOSTED_FEE_TOO_HIGH", { fee: tx.fee });
  const maxTime = BigInt(tx.timeBounds?.maxTime ?? "0");
  if (maxTime <= want.now || maxTime > want.now + want.maxTtlSecs) refuse("HOSTED_BAD_TIMEBOUNDS");
  if (tx.ledgerBounds || tx.minAccountSequence || tx.extraSigners?.length) refuse("HOSTED_UNEXPECTED_PRECONDITION");
  if (tx.operations.length !== 1) refuse("HOSTED_OPERATION_COUNT", { operations: String(tx.operations.length) });
  const op = tx.operations[0]!;
  if (op.type !== "invokeHostFunction") return refuse("HOSTED_WRONG_OPERATION", { type: op.type });
  if (op.source !== undefined && op.source !== want.source) refuse("HOSTED_SOURCE_MISMATCH");
  if (op.func.type !== "hostFunctionTypeInvokeContract") return refuse("HOSTED_NOT_A_CONTRACT_CALL");
  const call = op.func.invokeContract;
  if (Address.fromScAddress(call.contractAddress).toString() !== want.contract) refuse("HOSTED_CONTRACT_MISMATCH");
  if (call.functionName.toString() !== want.fn) refuse("HOSTED_FUNCTION_MISMATCH");
  const got = call.args.map((a) => a.toXdr("base64"));
  if (got.length !== want.args.length || got.some((a, i) => a !== want.args[i]!.toXdr("base64"))) refuse("HOSTED_ARGS_MISMATCH");
  assertExactAuth(op.auth ?? [], want.auth, want.source);
  return tx;
}
