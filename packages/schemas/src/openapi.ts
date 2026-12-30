import { z } from "zod";
import { errorSchema } from "./common.ts";
import { PHOTO_TYPES } from "./people.ts";
import { routes, type RouteDef } from "./routes.ts";

const json = (schema: z.ZodType, io: "input" | "output"): Record<string, unknown> => {
  const result = z.toJSONSchema(schema, { io, unrepresentable: "any" }) as Record<string, unknown>;
  delete result.$schema;
  return result;
};
const content = (schema: Record<string, unknown>) => ({ "application/json": { schema } });

function parameters(route: RouteDef): unknown[] {
  const list: unknown[] = [...route.path.matchAll(/:([A-Za-z]+)/g)].map((m) => ({ name: m[1], in: "path", required: true, schema: { type: "string" } }));
  if (route.query) {
    const properties = (json(route.query, "input").properties ?? {}) as Record<string, unknown>;
    for (const [name, schema] of Object.entries(properties)) list.push({ name, in: "query", required: false, schema });
  }
  if (route.method !== "GET") {
    list.push({ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", pattern: "^[A-Za-z0-9_-]{8,128}$" } });
    list.push({ name: "Origin", in: "header", required: true, schema: { type: "string" } });
  }
  if (route.stream) list.push({ name: "Last-Event-ID", in: "header", required: false, schema: { type: "string" } });
  return list;
}

export function openApiDocument(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [operationId, route] of Object.entries(routes) as [string, RouteDef][]) {
    const path = route.path.replace(/:([A-Za-z]+)/g, "{$1}");
    const ok = route.image
      ? Object.fromEntries(PHOTO_TYPES.map((type) => [type, { schema: { type: "string", format: "binary" } }]))
      : route.file ? { [route.file]: { schema: { type: "string" } } } : content(json(route.response, "output"));
    (paths[path] ??= {})[route.method.toLowerCase()] = {
      operationId,
      summary: route.summary,
      security: route.auth === "session" ? [{ session: [] }] : route.auth === "optional" ? [{ session: [] }, {}] : [],
      parameters: parameters(route),
      ...(route.body ? { requestBody: { required: true, content: content(json(route.body, "input")) } } : {}),
      responses: {
        "200": { description: "OK", content: route.stream ? { ...ok, "text/event-stream": { schema: { type: "string" } } } : ok },
        default: { description: "Typed refusal", content: content(json(errorSchema, "output")) },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "Sync Stellar API", version: "0.1.0", description: "Stellar testnet only." },
    components: { securitySchemes: { session: { type: "apiKey", in: "cookie", name: "__Host-sync_session" } } },
    paths,
  };
}
