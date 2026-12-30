/**
 * The JSON Schema that goes to Claude. Lengths, ranges and list sizes are only hints there and some are refused,
 * so they are taken out; our own zod check is the real one. No schema may hold `oneOf`: unions are `anyOf`.
 */
import { z } from "zod";

const DROPPED: ReadonlySet<string> = new Set([
  "$schema", "minLength", "maxLength", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "maxItems", "propertyNames", "format",
]);

function strip(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strip);
  if (typeof node !== "object" || node === null) return node;
  return Object.fromEntries(Object.entries(node).flatMap(([key, value]) => {
    if (DROPPED.has(key) || (key === "minItems" && (value as number) > 1)) return [];
    // Under `properties` the keys are field names, not keywords.
    if (key === "properties") return [[key, Object.fromEntries(Object.entries(value as object).map(([name, child]) => [name, strip(child)]))]];
    return [[key, strip(value)]];
  }));
}

export const claudeSchema = (schema: z.ZodType): Record<string, unknown> => strip(z.toJSONSchema(schema, { reused: "inline" })) as Record<string, unknown>;
