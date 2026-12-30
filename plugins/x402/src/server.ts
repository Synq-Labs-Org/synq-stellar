/**
 * A paid HTTP resource using the upstream x402 resource server. A payment header that was already settled gets the
 * same response again without a second settlement, so a buyer that lost the reply can recover what it paid for.
 */
import { createHash } from "node:crypto";
import http from "node:http";
import { HTTPFacilitatorClient, x402HTTPResourceServer, x402ResourceServer, type FacilitatorClient, type HTTPAdapter } from "@x402/core/server";
import { ExactStellarScheme } from "@x402/stellar/exact/server";

export interface PaidServiceOptions {
  /** Path only, for example "/v1/observations". */
  readonly path: string;
  readonly payTo: string;
  readonly asset: string;
  readonly priceAtoms: bigint;
  readonly maxTimeoutSeconds: number;
  /** The public origin used in the challenge, for example "http://127.0.0.1:4021". */
  readonly origin: () => string;
  readonly produce: () => Promise<string>;
  readonly facilitator?: FacilitatorClient;
  /** Counts for tests and logs. */
  readonly onSettle?: (txHash: string) => void;
}

interface Reply { readonly status: number; readonly headers: Record<string, string>; readonly body: string }

export async function createPaidService(options: PaidServiceOptions): Promise<http.Server> {
  const resourceServer = new x402ResourceServer(options.facilitator ?? new HTTPFacilitatorClient({ url: "https://x402.org/facilitator" }))
    .register("stellar:testnet", new ExactStellarScheme());
  await resourceServer.initialize();
  let paid: x402HTTPResourceServer | null = null;
  const routes = () => paid ??= new x402HTTPResourceServer(resourceServer, {
    [`GET ${options.path}`]: {
      resource: `${options.origin()}${options.path}`,
      description: "Developer-run market observations (testnet)",
      mimeType: "application/json",
      accepts: {
        scheme: "exact", network: "stellar:testnet", payTo: options.payTo, maxTimeoutSeconds: options.maxTimeoutSeconds,
        price: { asset: options.asset, amount: options.priceAtoms.toString() },
      },
    },
  });
  /** Keyed by the hash of the payment header. In memory: a restart loses redelivery, never money. */
  const replies = new Map<string, Promise<Reply>>();
  const json = (status: number, body: unknown, headers: Record<string, string> = {}): Reply =>
    ({ status, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body ?? {}) });

  async function handle(request: http.IncomingMessage, url: URL): Promise<{ reply: Reply; settled: boolean }> {
    const header = (name: string) => [request.headers[name.toLowerCase()]].flat()[0];
    const adapter: HTTPAdapter = {
      getHeader: header, getMethod: () => request.method ?? "GET", getPath: () => url.pathname, getUrl: () => url.href,
      getAcceptHeader: () => header("accept") ?? "application/json", getUserAgent: () => header("user-agent") ?? "",
    };
    const result = await routes().processHTTPRequest({ adapter, path: url.pathname, method: adapter.getMethod() });
    if (result.type === "no-payment-required") return { reply: json(404, { error: "not found" }), settled: false };
    if (result.type === "payment-error") {
      return { reply: json(result.response.status, result.response.body, result.response.headers), settled: false };
    }
    const body = await options.produce();
    const settlement = await routes().processSettlement(result.paymentPayload, result.paymentRequirements, result.declaredExtensions);
    if (!settlement.success) {
      return { reply: json(settlement.response.status, settlement.response.body, settlement.response.headers), settled: false };
    }
    options.onSettle?.(settlement.transaction);
    return { reply: { status: 200, headers: { "content-type": "application/json", ...settlement.headers }, body }, settled: true };
  }

  return http.createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", options.origin());
      const signature = [request.headers["payment-signature"]].flat()[0];
      const key = signature && url.pathname === options.path ? createHash("sha256").update(signature).digest("hex") : null;
      let pending = key ? replies.get(key) : undefined;
      if (!pending) {
        const run = handle(request, url);
        pending = run.then((r) => r.reply);
        if (key) {
          replies.set(key, pending);
          run.then((r) => { if (!r.settled) replies.delete(key); else if (replies.size > 1000) replies.delete(replies.keys().next().value!); },
            () => replies.delete(key));
        }
      }
      const reply = await pending;
      response.writeHead(reply.status, reply.headers).end(reply.body);
    })().catch((error: unknown) => {
      console.error("research-demo request failed:", (error as Error).message);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
}
