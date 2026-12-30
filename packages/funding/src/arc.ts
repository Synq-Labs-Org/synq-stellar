/** The real SourcePorts for the source chains. They read receipts and re-send stored bytes; they hold no key. */
import { Refusal } from "@sync-stellar/domain";
import { ARC, chainOf } from "@sync-stellar/plugin-cctp";
import { createPublicClient, http, keccak256, TransactionNotFoundError, TransactionReceiptNotFoundError, type Hex } from "viem";
import type { SourcePort } from "./ports.ts";

export const createArcSource = (rpcUrl: string = ARC.rpcUrl): SourcePort => createChainSource(ARC.domain, rpcUrl);

export function createChainSource(domain: number, rpcUrl: string = chainOf(domain).rpcUrls[0]): SourcePort {
  const chain = chainOf(domain);
  const client = createPublicClient({ transport: http(rpcUrl) });
  const onChain = async () => { if ((await client.getChainId()) !== chain.chainId) throw new Refusal("NETWORK_MISMATCH", { chain: chain.slug }); };
  return {
    async receipt(txHash) {
      await onChain();
      try {
        const r = await client.getTransactionReceipt({ hash: txHash as Hex });
        return { status: r.status, logs: r.logs.map((l) => ({ address: l.address, topics: l.topics, data: l.data })) };
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return null;
        throw error;
      }
    },
    async broadcast(raw) {
      await onChain();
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

/**
 * Receipts of any pinned chain. The second node is asked when the first fails or has none. A receipt is only a lead:
 * what counts is Circle's attestation over the same message, which the Stellar contracts check.
 */
export function createEvmSources(): Pick<SourcePort, "receipt"> {
  const made = new Map<string, SourcePort>();
  const source = (rpcUrl: string, domain: number) => {
    let found = made.get(rpcUrl);
    if (!found) made.set(rpcUrl, found = createChainSource(domain, rpcUrl));
    return found;
  };
  return {
    async receipt(txHash, domain = ARC.domain) {
      const [first, second] = chainOf(domain).rpcUrls;
      let failed: unknown;
      try {
        const found = await source(first, domain).receipt(txHash);
        if (found) return found;
      } catch (error) { failed = error; }
      try {
        return await source(second, domain).receipt(txHash);
      } catch (error) {
        if (failed) throw error;
        return null;
      }
    },
  };
}
