import { rpc } from "@stellar/stellar-sdk";
import { assertSameNetwork, testnetDescriptor, type NetworkDescriptor } from "@sync-stellar/domain";
import { lightLedger } from "./frugal.ts";
import { steady } from "./node.ts";

/** The subset of the RPC server this package uses, so tests can supply a labelled fixture. */
export type RpcPort = Pick<rpc.Server,
  "getNetwork" | "getAccount" | "getLatestLedger" | "simulateTransaction" | "sendTransaction" | "getTransaction" | "getLedgerEntries" | "getEvents" | "getHealth">;

/** What kind of data a reader returns. A server labels what it serves with its reader's class, never with its own guess. */
export type DataClass = "LOCAL_UNIT" | "LOCAL_UPSTREAM" | "TESTNET_READ";

export interface ChainClient {
  readonly network: NetworkDescriptor;
  readonly evidence: DataClass;
  /** Returns the RPC only after its passphrase was observed to be testnet's. */
  rpc(): Promise<RpcPort>;
}

/** Testnet only: any other passphrase, configured or observed, is refused before anything is built or signed. */
export function createChainClient(options: { rpcUrl: string; passphrase?: string; server?: RpcPort; evidence?: DataClass }): ChainClient {
  const network = testnetDescriptor(options.rpcUrl, options.passphrase);
  const server: RpcPort = steady(options.server
    ?? lightLedger(new rpc.Server(network.rpcUrl, { allowHttp: network.rpcUrl.startsWith("http:"), timeout: 20_000 }) as RpcPort));
  let verified: Promise<RpcPort> | null = null;
  return {
    network,
    // A supplied server is a fixture unless the caller says otherwise, so that nothing injected can pass for testnet.
    evidence: options.evidence ?? (options.server ? "LOCAL_UNIT" : "TESTNET_READ"),
    rpc() {
      verified ??= server.getNetwork().then((observed) => {
        assertSameNetwork(network, observed.passphrase);
        return server;
      }).catch((error: unknown) => {
        verified = null;
        throw error;
      });
      return verified;
    },
  };
}
