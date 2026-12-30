/** Reads the chain to decide whether one signed authorization (identified by its nonce) was executed. */
import { Address, nativeToScVal, rpc, scValToNative, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { Refusal, TESTNET_PASSPHRASE } from "@sync-stellar/domain";

export interface ExpectedPayment {
  readonly nonce: string;
  readonly from: string;
  readonly to: string;
  readonly asset: string;
  readonly amount: bigint;
}

export type TxCheck =
  | { readonly status: "PAID"; readonly ledger: number }
  | { readonly status: "FAILED" | "NOT_FOUND" | "OTHER" };

export interface ChainPort {
  latestLedger(): Promise<number>;
  checkPayment(txHash: string, expected: ExpectedPayment): Promise<TxCheck>;
  /** `complete` means every ledger of the range was searched. */
  findPayment(expected: ExpectedPayment, fromLedger: number, toLedger: number):
    Promise<{ readonly txHash: string; readonly ledger: number } | { readonly txHash: null; readonly complete: boolean }>;
}

export interface SignedTransfer {
  readonly from: string;
  readonly to: string;
  readonly asset: string;
  readonly amount: bigint;
  readonly authAddress: string;
  readonly nonce: string;
  readonly validUntilLedger: number;
}

/** Decodes a transaction that is exactly one `transfer` with one address authorization and no sub-invocation. */
export function readTransfer(tx: Transaction): SignedTransfer | null {
  const op = tx.operations[0];
  if (tx.operations.length !== 1 || op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") return null;
  const call = op.func.invokeContract;
  const entry = op.auth?.[0];
  if (op.auth?.length !== 1 || !entry || String(call.functionName) !== "transfer" || call.args.length !== 3) return null;
  const c = entry.credentials;
  const credentials = c.type === "sorobanCredentialsAddress" ? c.address
    : c.type === "sorobanCredentialsAddressV2" ? c.addressV2 : null;
  const root = entry.rootInvocation;
  if (!credentials || root.subInvocations.length !== 0 || root.function.type !== "sorobanAuthorizedFunctionTypeContractFn"
    || root.function.contractFn.toXDR("base64") !== call.toXDR("base64")) return null;
  const [from, to, amount] = call.args.map((a) => scValToNative(a) as unknown);
  if (typeof from !== "string" || typeof to !== "string" || typeof amount !== "bigint") return null;
  return {
    from, to, amount, asset: Address.fromScAddress(call.contractAddress).toString(),
    authAddress: Address.fromScAddress(credentials.address).toString(),
    nonce: String(credentials.nonce), validUntilLedger: credentials.signatureExpirationLedger,
  };
}

export function matches(t: SignedTransfer | null, e: ExpectedPayment): boolean {
  return t !== null && t.from === e.from && t.authAddress === e.from && t.to === e.to && t.asset === e.asset
    && t.amount === e.amount && t.nonce === e.nonce;
}

/** For callers outside the workspace packages (services/research-demo has no dependencies of its own). */
export const testnetRpc = (rpcUrl: string): rpc.Server => new rpc.Server(rpcUrl, { timeout: 20_000 });

export function rpcChain(rpcUrl: string): ChainPort {
  const server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http:"), timeout: 20_000 });
  let network: Promise<void> | null = null;
  const testnet = () => network ??= server.getNetwork().then((n) => {
    if (n.passphrase !== TESTNET_PASSPHRASE) throw new Refusal("NETWORK_MISMATCH", { profile: "TESTNET" });
  }).catch((error: unknown) => { network = null; throw error; });

  async function checkPayment(txHash: string, expected: ExpectedPayment): Promise<TxCheck> {
    await testnet();
    const found = await server.getTransaction(txHash);
    if (found.status === rpc.Api.GetTransactionStatus.NOT_FOUND) return { status: "NOT_FOUND" };
    if (found.status === rpc.Api.GetTransactionStatus.FAILED) return { status: "FAILED" };
    const parsed = TransactionBuilder.fromXDR(found.envelopeXdr.toXDR("base64"), TESTNET_PASSPHRASE);
    const inner = parsed instanceof Transaction ? parsed : parsed.innerTransaction;
    return matches(readTransfer(inner), expected) ? { status: "PAID", ledger: found.ledger } : { status: "OTHER" };
  }

  return {
    checkPayment,
    async latestLedger() {
      await testnet();
      return (await server.getLatestLedger()).sequence;
    },
    async findPayment(expected, fromLedger, toLedger) {
      await testnet();
      const address = (a: string) => nativeToScVal(Address.fromString(a)).toXDR("base64");
      const filters: rpc.Api.EventFilter[] = [{
        type: "contract", contractIds: [expected.asset],
        topics: [[xdr.ScVal.scvSymbol("transfer").toXDR("base64"), address(expected.from), address(expected.to), "*"]],
      }];
      const none = (complete: boolean) => ({ txHash: null, complete });
      let request: rpc.Api.GetEventsRequest = { filters, startLedger: fromLedger, limit: 100 };
      // Bounded: a range that needs more pages than this is reported as incomplete, never as absent.
      for (let page = 0; page < 20; page++) {
        const result = await server.getEvents(request);
        for (const event of result.events) {
          if (event.ledger > toLedger) return none(true);
          const check = await checkPayment(event.txHash, expected);
          if (check.status === "PAID") return { txHash: event.txHash, ledger: check.ledger };
        }
        // The cursor's upper 32 bits are the ledger the search reached.
        const reached = Number(BigInt(result.cursor.split("-")[0]!) >> 32n);
        if (reached >= toLedger) return none(true);
        if (result.events.length === 0 && reached >= result.latestLedger) return none(result.latestLedger >= toLedger);
        request = { filters, cursor: result.cursor, limit: 100 };
      }
      return none(false);
    },
  };
}
