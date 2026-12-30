/** The goal routes, called the way lib/api.ts calls the others: same origin, typed by the shared schemas, every response parsed. */
import { goalRoutes } from "@sync-stellar/schemas";
import type { z } from "zod";
import { ApiFailure, failureOf, limited, sessionLost, signingHeaders } from "./api.ts";

type Routes = typeof goalRoutes;
export type GoalRoute = keyof Routes;
type BodyOf<N extends GoalRoute> = Routes[N] extends { body: infer S extends z.ZodType } ? z.infer<S> : never;

export async function goalApi<N extends GoalRoute>(
  name: N, options: { id?: string; body?: BodyOf<N>; key?: string; signal?: AbortSignal },
): Promise<z.infer<Routes[N]["response"]>> {
  const route = goalRoutes[name];
  const headers: Record<string, string> = { accept: "application/json" };
  if (route.method === "POST") Object.assign(headers, signingHeaders(), { "idempotency-key": options.key ?? crypto.randomUUID() });
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return limited(route.path.replace(":id", encodeURIComponent(options.id ?? "")), {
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
