/**
 * How large a parsed body may be before a schema looks at it: no schema of these routes needs more, and the validation
 * library must not be handed an arbitrarily large or deep value.
 */
export const BOUNDS = { stringLength: 16_384, arrayLength: 8, keys: 16, depth: 5 } as const;

export interface Bounds { readonly stringLength: number; readonly arrayLength: number; readonly keys: number; readonly depth: number }

/** For the older routes, whose schemas allow longer lists: 64 message IDs, 17 preference fields. */
export const GENERAL_BOUNDS: Bounds = { stringLength: 16_384, arrayLength: 64, keys: 32, depth: 5 };

export function withinBounds(value: unknown, bounds: Bounds = BOUNDS, depth = 0): boolean {
  if (typeof value === "string") return value.length <= bounds.stringLength;
  if (typeof value !== "object" || value === null) return true;
  if (depth >= bounds.depth) return false;
  if (Array.isArray(value)) return value.length <= bounds.arrayLength && value.every((item) => withinBounds(item, bounds, depth + 1));
  const entries = Object.entries(value);
  return entries.length <= bounds.keys && entries.every(([key, item]) => key.length <= 64 && withinBounds(item, bounds, depth + 1));
}
