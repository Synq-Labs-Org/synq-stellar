/**
 * The ledger and guest ports over a testnet RPC node. Reading changes nothing. The only thing ever submitted is a
 * transaction a guest signed, which this service built and compared by hash first.
 *
 * Transfers are read from the ledger's own token events, so a classic payment and a token contract's `transfer` look
 * alike. Only the registry's contracts are given a registry asset ID; an event of any other contract is `other:`.
 */
import { Account, Address, Contract, Memo, nativeToScVal, Operation, rpc, scValToNative, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { formatAtoms, Refusal } from "@sync-stellar/domain";
import { ASSETS, stellarAsset } from "@sync-stellar/registry";
import type { GuestPort, LedgerPort, VerifiedTransfer } from "../ports.ts";
import { GUEST_SECONDS } from "../invoices.ts";

/** Room for the clock of the node and for the ledger that closes last within a time bound. */
const CLOSE_MARGIN_SECONDS = 60;
/** The most a guest's classic payment offers as a fee: 0.001 XLM. The network takes what it needs of it. */
const GUEST_FEE = "10000";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/** The node's per-operation contract events, as transfers in ledger order. */
function transfersOf(events: readonly (readonly xdr.ContractEvent[])[]): { from: string; to: string; assetId: string; atoms: string }[] {
  const out: { from: string; to: string; assetId: string; atoms: string }[] = [];
  for (const event of events.flat()) {
    if (!event.contractId) continue;
    const { topics, data } = event.body.v0;
    const [name, from, to] = topics.map((t) => scValToNative(t) as unknown);
    if (name !== "transfer" || typeof from !== "string" || typeof to !== "string") continue;
    const value = scValToNative(data) as unknown;
    const amount = typeof value === "bigint" ? value : (value as { amount?: unknown } | null)?.amount;
    if (typeof amount !== "bigint" || amount <= 0n) continue;
    const contract = Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(event.contractId)).toString();
    out.push({ from, to, assetId: ASSETS.find((a) => a.contract === contract)?.id ?? `other:${contract}`, atoms: amount.toString() });
  }
  return out;
}

export function rpcLedger(client: ChainClient): LedgerPort {
  const { networkId, passphrase } = client.network;
  return {
    async lookup(txHash, validUntil) {
      const server = await client.rpc();
      const found = await server.getTransaction(txHash);
      if (found.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
        const until = validUntil === null ? NaN : Date.parse(validUntil) / 1000;
        // Shut only if the node's history covers the whole time it could have landed and has moved past it.
        const closed = Number(found.latestLedgerCloseTime) > until + CLOSE_MARGIN_SECONDS
          && Number(found.oldestLedgerCloseTime) < until - GUEST_SECONDS - CLOSE_MARGIN_SECONDS;
        return { state: "NOT_FOUND", closed };
      }
      // The answer must be the transaction asked for, whether by its own hash or by the one a fee was added around.
      const tx = TransactionBuilder.fromXdr(found.envelopeXdr.toXDR("base64"), passphrase);
      const inner = tx instanceof Transaction ? tx : tx.innerTransaction;
      if (![tx, inner].some((t) => hex(t.hash()) === txHash)) throw new Refusal("READ_UNAVAILABLE");
      if (found.status === rpc.Api.GetTransactionStatus.FAILED) return { state: "FAILED" };
      const events = found.events?.contractEventsXdr;
      // A node that does not report events cannot show what moved.
      if (!events) throw new Refusal("READ_UNAVAILABLE");
      const memo = inner.memo.type === "hash" ? Buffer.from(inner.memo.value as Buffer).toString("hex") : null;
      const at = new Date(Number(found.createdAt) * 1000).toISOString();
      return {
        state: "CONFIRMED",
        transfers: transfersOf(events).map((t, opIndex): VerifiedTransfer =>
          ({ networkId, txHash, opIndex, ledger: found.ledger, closedAt: at, memoHash: memo, ...t })),
      };
    },
  };
}

export function rpcGuests(client: ChainClient): GuestPort {
  const { networkId, passphrase } = client.network;
  const parse = (signedXdr: string): Transaction | null => {
    try {
      const tx = TransactionBuilder.fromXdr(signedXdr, passphrase);
      return tx instanceof Transaction ? tx : null;
    } catch {
      return null;
    }
  };
  return {
    async build(terms) {
      const asset = ASSETS.find((a) => a.id === terms.assetId);
      if (!asset || terms.networkId !== networkId) throw new Refusal("ASSET_UNKNOWN");
      const server = await client.rpc();
      let account: Account;
      try {
        account = await server.getAccount(terms.from);
      } catch {
        // Not found, or the node could not say: either way nothing can be prepared for this address now.
        throw new Refusal("PAYMENT_NOT_POSSIBLE");
      }
      const timebounds = { minTime: 0, maxTime: Math.floor(Date.parse(terms.validUntil) / 1000) };
      const builder = new TransactionBuilder(account, { fee: GUEST_FEE, networkPassphrase: passphrase, timebounds });
      let tx: Transaction;
      if (terms.to.startsWith("G")) {
        tx = builder.addOperation(Operation.payment({ destination: terms.to, asset: stellarAsset(asset), amount: formatAtoms(BigInt(terms.atoms), asset.decimals) }))
          .addMemo(Memo.hash(terms.reference)).build();
      } else {
        // A transaction that calls a contract cannot carry a memo: this one is found again by its hash.
        const call = builder.addOperation(new Contract(asset.contract!).call("transfer",
          new Address(terms.from).toScVal(), new Address(terms.to).toScVal(), nativeToScVal(BigInt(terms.atoms), { type: "i128" }))).build();
        const simulated = await server.simulateTransaction(call);
        if (!rpc.Api.isSimulationSuccess(simulated) || rpc.Api.isSimulationRestore(simulated)) throw new Refusal("PAYMENT_NOT_POSSIBLE");
        // The payer's own signature on the transaction must be the only one asked for.
        if (simulated.result?.auth.some((a) => a.credentials.type !== "sorobanCredentialsSourceAccount")) throw new Refusal("PAYMENT_NOT_POSSIBLE");
        tx = rpc.assembleTransaction(call, simulated).build();
      }
      return { xdr: tx.toXdr(), txHash: hex(tx.hash()) };
    },
    isPrepared(network, signedXdr, txHash) {
      const tx = network === networkId ? parse(signedXdr) : null;
      return tx !== null && tx.signatures.length > 0 && hex(tx.hash()) === txHash;
    },
    async send(signedXdr) {
      const tx = parse(signedXdr);
      if (!tx) throw new Refusal("GUEST_TRANSACTION_CHANGED");
      await (await client.rpc()).sendTransaction(tx);
    },
  };
}
