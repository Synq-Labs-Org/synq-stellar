/**
 * The one way this package reaches a Soroban node: a listed https host that resolves to public addresses, no redirect,
 * and limits on time and size. (The one exception is a node on this machine, for the local test network.)
 */
import { rpc } from "@stellar/stellar-sdk";
import { assertPublicHost, checkUrlAllowed, type LookupResult } from "./hosts.ts";

export const RPC_TIMEOUT_MS = 10_000;
export const RPC_MAX_BYTES = 2 * 1024 * 1024;

export interface RpcOptions {
  readonly timeoutMs?: number;
  readonly lookupFn?: (hostname: string) => Promise<readonly LookupResult[]>;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost"]);

export function pinnedRpcServer(
  url: string,
  hosts: ReadonlySet<string>,
  options: RpcOptions & { readonly allowLoopback?: boolean } = {},
): rpc.Server {
  const parsed = new URL(url);
  const local = options.allowLoopback === true && parsed.protocol === "http:" && LOOPBACK.has(parsed.hostname);
  if (!local) checkUrlAllowed(url, hosts);
  const server = new rpc.Server(url, { allowHttp: local, timeout: options.timeoutMs ?? RPC_TIMEOUT_MS });
  server.httpClient.defaults.maxRedirects = 0;
  server.httpClient.defaults.maxContentLength = RPC_MAX_BYTES;
  if (!local) {
    server.httpClient.interceptors.request.use(async (config) => {
      await assertPublicHost(parsed.hostname, options.lookupFn);
      return config;
    });
  }
  return server;
}
