/** The real SourcePort for Arc testnet. It reads receipts and re-sends stored bytes; it holds no key. */
import { Refusal } from "@sync-stellar/domain";
import { ARC } from "@sync-stellar/plugin-cctp";
import { createPublicClient, http, keccak256, TransactionNotFoundError, TransactionReceiptNotFoundError, type Hex } from "viem";
import type { SourcePort } from "./ports.ts";

export function createArcSource(rpcUrl: string = ARC.rpcUrl): SourcePort {
  const client = createPublicClient({ transport: http(rpcUrl) });
  const onArc = async () => { if ((await client.getChainId()) !== ARC.chainId) throw new Refusal("NETWORK_MISMATCH", { chain: "arc" }); };
  return {
    async receipt(txHash) {
      await onArc();
      try {
        const r = await client.getTransactionReceipt({ hash: txHash as Hex });
        return { status: r.status, logs: r.logs.map((l) => ({ address: l.address, topics: l.topics, data: l.data })) };
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return null;
        throw error;
      }
    },
    async broadcast(raw) {
      await onArc();
      try {
        await client.sendRawTransaction({ serializedTransaction: raw });
      } catch (error) {
        // The node refuses bytes it already has; that is success if it knows the hash.
        try { await client.getTransaction({ hash: keccak256(raw) }); } catch (lookup) {
          if (lookup instanceof TransactionNotFoundError) throw error;
          throw lookup;
        }
      }
    },
  };
}
