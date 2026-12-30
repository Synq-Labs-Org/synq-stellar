import { createHash } from "node:crypto";
import { Refusal } from "@sync-stellar/domain";

/** Sorted keys, no whitespace. Only safe integers, strings, booleans, null, arrays and plain objects. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
  }
  throw new Refusal("TERMS_NOT_CANONICAL");
}

/** Terms the contract does not enforce. Members consent to them through `terms_hash`. */
export interface MandateTerms {
  readonly schema: 1;
  readonly objective: string;
  readonly horizonDays: number;
  readonly maxExitDays: number;
  readonly assets: readonly string[];
  readonly protocols: readonly string[];
  readonly sourceMessageIds: readonly string[];
}

export function termsHash(terms: MandateTerms): string {
  return createHash("sha256").update(canonicalJson({ ...terms }), "utf8").digest("hex");
}
