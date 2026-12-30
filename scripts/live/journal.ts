/**
 * The hash-first transaction journal the live scripts share: a transaction's hash and signed bytes are saved before it
 * is sent, and a rerun looks the hash up instead of sending again. No side effect on import.
 */
import { rpc, Transaction, TransactionBuilder } from "../../packages/identity/test/sdk.ts";
import type { ChainClient } from "../../packages/chain-stellar/src/client.ts";
import { decodeFacts, type TxFacts } from "./facts.ts";

export interface JournalState {
  pending: Record<string, { hash: string; xdr: string; maxTime: number }>;
  txs: Record<string, TxFacts>;
}

export interface JournalPorts {
  /** The only source of the server: it refuses an endpoint that is not testnet. */
  client: ChainClient;
  state: JournalState;
  /** Must be durable when it returns. */
  save: () => void;
  /** Told about a newly built transaction before it is saved. */
  built?: (label: string, tx: Transaction) => void;
  sleep?: (ms: number) => Promise<unknown>;
}

export function createJournal(ports: JournalPorts) {
  const { client, state, save } = ports;
  const { passphrase } = client.network;
  const rpcServer = async () => (await client.rpc()) as rpc.Server;
  const sleep = ports.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  async function lookup(label: string, hash: string, attempts = 45): Promise<TxFacts | null> {
    const server = await rpcServer();
    for (let i = 0; i < attempts; i++) {
      const found = await server.getTransaction(hash).catch(() => null);
      if (found && found.status !== "NOT_FOUND") return decodeFacts(label, hash, found, passphrase);
      await sleep(1000);
    }
    return null;
  }

  function finish(facts: TxFacts): TxFacts {
    state.txs[facts.label] = facts;
    delete state.pending[facts.label];
    save();
    console.log(`  ${facts.label}: ${facts.status} ${facts.hash}${facts.contractErrors.length ? ` [${facts.contractErrors}]` : ""}`);
    return facts;
  }

  /** Sends the transaction `build` returns (already signed) exactly once per label. */
  async function journal(label: string, build: () => Promise<Transaction>): Promise<TxFacts> {
    if (state.txs[label]) return state.txs[label]!;
    const server = await rpcServer();
    const pending = state.pending[label];
    if (pending) {
      const found = await lookup(label, pending.hash, 5);
      if (found) return finish(found);
      const probe = await server.getTransaction(pending.hash);
      const closed = Number(probe.latestLedgerCloseTime);
      if (closed <= pending.maxTime) {
        // Still includable: the stored bytes are the only ones that may be sent.
        await server.sendTransaction(TransactionBuilder.fromXdr(pending.xdr, passphrase) as Transaction);
        const late = await lookup(label, pending.hash, 90);
        if (late) return finish(late);
        throw new Error(`UNKNOWN outcome ${label} ${pending.hash}: rerun later`);
      }
      if (Number(probe.oldestLedgerCloseTime) > pending.maxTime - 300) throw new Error(`RETENTION_GAP ${label} ${pending.hash}: check an explorer before retrying`);
      console.log(`  ${label}: ${pending.hash} expired unincluded; rebuilding`);
      delete state.pending[label];
    }
    const tx = await build();
    ports.built?.(label, tx);
    const hash = Buffer.from(tx.hash()).toString("hex");
    state.pending[label] = { hash, xdr: tx.toXdr(), maxTime: Number(tx.timeBounds!.maxTime) };
    save();
    const sent = await server.sendTransaction(tx);
    if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
      const found = await lookup(label, hash, 3);
      if (found) return finish(found);
      delete state.pending[label];
      save();
      throw new Error(`${label}: not accepted (${sent.status} ${sent.errorResult?.toXdr("base64") ?? ""})`);
    }
    const found = await lookup(label, hash, 90);
    if (!found) throw new Error(`UNKNOWN outcome ${label} ${hash}: rerun to reconcile`);
    return finish(found);
  }

  return { journal, lookup, finish };
}
