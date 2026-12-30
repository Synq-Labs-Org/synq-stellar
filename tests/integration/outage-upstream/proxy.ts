/**
 * FAULT INJECTION in front of the real testnet RPC. Requests are forwarded unless a fault or a replaced answer is set.
 * A replaced answer is one the real node gave earlier, so it stands for a node that lags.
 */
import { rpc, TransactionBuilder } from "../../../packages/identity/test/sdk.ts";
import { createChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { faultServer, type Fault } from "../../adversarial/outage/fault-server.ts";
import { PASSPHRASE, RPC_URL } from "./lib.ts";

export interface Call { method: string; params: Record<string, unknown> }
/** `provider` answered it; `injected` means the answer was set here instead of passed on. */
export interface Seen extends Call { provider: string; injected: boolean }

/** A second public testnet RPC, run by Gateway.fm (listed at developers.stellar.org/docs/data/apis/rpc/providers); no key. */
export const SECOND_RPC_URL = "https://soroban-rpc.testnet.stellar.gateway.fm";

export async function rpcProxy() {
  const state: { fault?: (call: Call) => Fault | undefined; replace?: (call: Call) => unknown; route?: (call: Call) => string } = {};
  const calls: Seen[] = [];
  const forward = async (body: string, url = RPC_URL) => {
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(20_000) });
    return { status: response.status, body: await response.text() };
  };
  const arrived = new Map<string, Seen[]>();
  const server = await faultServer(async (_req, body) => {
    const request = JSON.parse(body) as Call & { id: unknown };
    const replaced = await state.replace?.(request);
    const seen = arrived.get(body)?.shift();
    const url = seen?.provider ?? RPC_URL;
    if (replaced === undefined) return forward(body, url);
    if (seen) seen.injected = true;
    return { status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: request.id, result: replaced }) };
  }, (_req, body) => {
    const request = JSON.parse(body) as Call;
    const fault = state.fault?.(request);
    // A fault that never handles the request leaves nothing to take the entry back out.
    const seen: Seen = { ...request, provider: state.route?.(request) ?? RPC_URL, injected: fault !== undefined };
    calls.push(seen);
    if (fault === undefined || fault === "hang-after" || fault === "reset-after") arrived.set(body, [...(arrived.get(body) ?? []), seen]);
    return fault;
  });
  const sdk = new rpc.Server(server.url, { allowHttp: true, timeout: 6_000 });
  return {
    url: server.url,
    close: server.close,
    state,
    calls,
    client: () => createChainClient({ rpcUrl: server.url, server: sdk as unknown as RpcPort }),
    /** Hashes of every send that reached the proxy. */
    sends: () => calls.filter((c) => c.method === "sendTransaction")
      .map((c) => Buffer.from(TransactionBuilder.fromXdr(c.params.transaction as string, PASSPHRASE).hash()).toString("hex")),
    heal() { delete state.fault; delete state.replace; },
    /** The node's answer as it is now, to be replayed later. */
    async answer(method: string, params?: Record<string, unknown>, url?: string): Promise<Record<string, unknown>> {
      const reply = await forward(JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }), url);
      return (JSON.parse(reply.body) as { result: Record<string, unknown> }).result;
    },
  };
}
