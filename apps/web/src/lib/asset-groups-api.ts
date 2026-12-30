/**
 * The routes of groups that hold USDC, XLM or both, called the same way as lib/api.ts calls the others: same origin,
 * typed by the shared schemas, every response parsed.
 */
import { assetGroupRoutes } from "@sync-stellar/schemas";
import type { z } from "zod";
import { ApiFailure, failureOf, limited, sessionLost, signingHeaders } from "./api.ts";

type Routes = typeof assetGroupRoutes;
export type AssetRoute = keyof Routes;
type Of<N extends AssetRoute, K extends string> = Routes[N] extends Record<K, infer S> ? (S extends z.ZodType ? z.infer<S> : never) : never;
export interface AssetCall<N extends AssetRoute> {
  params: Record<string, string>;
  query?: Record<string, string>;
  body?: Of<N, "body">;
  key?: string;
  signal?: AbortSignal;
}

export async function assetApi<N extends AssetRoute>(name: N, options: AssetCall<N>): Promise<z.infer<Routes[N]["response"]>> {
  const route = assetGroupRoutes[name];
  const path = route.path.replace(/:([A-Za-z]+)/g, (_m, p: string) => encodeURIComponent(options.params[p] ?? ""));
  const search = new URLSearchParams(options.query).toString();
  const headers: Record<string, string> = { accept: "application/json" };
  if (route.method === "POST") Object.assign(headers, signingHeaders(), { "idempotency-key": options.key ?? crypto.randomUUID() });
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return limited(search ? `${path}?${search}` : path, {
    method: route.method, headers, credentials: "same-origin",
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    ...(options.signal ? { signal: options.signal } : {}),
  }, async (response) => {
    if (!response.ok) {
      const failure = await failureOf(response);
      if (failure.code === "SESSION_EXPIRED" || failure.code === "UNAUTHENTICATED") sessionLost();
      throw failure;
    }
    const parsed = route.response.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new ApiFailure("UNREACHABLE", response.status);
    return parsed.data as z.infer<Routes[N]["response"]>;
  });
}
