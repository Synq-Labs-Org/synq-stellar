/**
 * The node as a rehearsal sees it: four reads and nothing else. There is no way to send through it, a simulation of
 * anything carrying a signature is refused, every call is counted, and both the count and the time have a ceiling.
 */
import type { ChainClient, RpcPort } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";

export const READS = ["getNetwork", "getLatestLedger", "getLedgerEntries", "simulateTransaction"] as const;
export type ReadPort = Pick<RpcPort, (typeof READS)[number]>;

export interface ReadOnlyNode {
  readonly client: ChainClient;
  calls(): number;
}

interface Signable { signatures?: unknown[]; operations?: { auth?: unknown[] }[] }

export function readOnlyNode(client: ChainClient, limit: { calls: number; deadline: number; now?: () => number }): ReadOnlyNode {
  const now = limit.now ?? Date.now;
  let calls = 0;
  const bounded = <T>(work: () => Promise<T>): Promise<T> => {
    const left = limit.deadline - now();
    if (left <= 0) return Promise.reject(new Refusal("EXIT_CHECK_LIMIT", { why: "TIMED_OUT" }));
    if (calls >= limit.calls) return Promise.reject(new Refusal("EXIT_CHECK_LIMIT", { why: "CALL_LIMIT" }));
    calls++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Refusal("EXIT_CHECK_LIMIT", { why: "TIMED_OUT" })), left);
    });
    return Promise.race([work(), late]).finally(() => clearTimeout(timer));
  };
  let port: Promise<ReadPort> | null = null;
  const narrow = (server: RpcPort): ReadPort => Object.freeze({
    getNetwork: () => bounded(() => server.getNetwork()),
    getLatestLedger: () => bounded(() => server.getLatestLedger()),
    getLedgerEntries: (...keys: Parameters<RpcPort["getLedgerEntries"]>) => bounded(() => server.getLedgerEntries(...keys)),
    simulateTransaction: (...args: Parameters<RpcPort["simulateTransaction"]>) => {
      const tx = args[0] as unknown as Signable;
      if (tx.signatures?.length || tx.operations?.some((o) => o.auth?.length)) return Promise.reject(new Refusal("SIGN_REFUSED", { field: "exit_check" }));
      return bounded(() => server.simulateTransaction(...args));
    },
  });
  return {
    calls: () => calls,
    client: {
      network: client.network,
      evidence: client.evidence,
      rpc: () => (port ??= client.rpc().then(narrow).catch((error: unknown) => {
        port = null;
        throw error;
      })) as Promise<RpcPort>,
    },
  };
}
