import { createHash } from "node:crypto";
import { Refusal } from "@sync-stellar/domain";

/**
 * Canonical JSON: keys in code-unit order, bigint as a decimal string, no whitespace.
 * Anything with more than one possible encoding (floats, undefined, class instances) is refused.
 */
export function canonical(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "bigint") return `"${value.toString()}"`;
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  if (Array.isArray(value)) return `[${Array.from(value, canonical).join(",")}]`;
  if (typeof value === "object") {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record).sort().map((k) => `${JSON.stringify(k)}:${canonical(record[k])}`).join(",")}}`;
    }
  }
  throw new Refusal("NOT_CANONICAL", { type: typeof value });
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export const contentHash = (value: unknown): string => sha256Hex(canonical(value));
