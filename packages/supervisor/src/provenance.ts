/**
 * Source trust. Whatever a tool returns is data with a provenance stamp: it is copied to plain JSON, frozen and hashed.
 * Nothing here or in any caller reads instructions, capabilities, recipients or tasks out of it.
 */
import { Refusal } from "@sync-stellar/domain";
import { canonical, sha256Hex } from "@sync-stellar/kernel";

export type SourceClass = "CHAIN" | "PROVIDER" | "MEMBER_CHAT" | "PAID_RESEARCH";
export type Origin = "LIVE" | "FIXTURE";

export interface Provenance {
  /** The registered adapter id, set by the registry and never taken from the content. */
  readonly source: string;
  readonly sourceClass: SourceClass;
  readonly origin: Origin;
  readonly trust: "TYPED_READ" | "UNTRUSTED_TEXT";
  readonly fetchedAt: string;
  readonly contentHash: string;
}

export interface Sourced { readonly provenance: Provenance; readonly data: unknown }

export const MAX_RESULT_CHARS = 256_000;

function freeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export function stamp(source: string, sourceClass: SourceClass, origin: Origin, raw: unknown, at = new Date()): Sourced {
  let json: string;
  try {
    // Canonical JSON drops functions, getters and prototypes: only data crosses.
    json = canonical(raw);
  } catch {
    throw new Refusal("SOURCE_INVALID", { source });
  }
  if (json.length > MAX_RESULT_CHARS) throw new Refusal("SOURCE_TOO_LARGE", { source });
  return Object.freeze({
    provenance: Object.freeze({
      source, sourceClass, origin,
      trust: sourceClass === "CHAIN" || sourceClass === "PROVIDER" ? "TYPED_READ" as const : "UNTRUSTED_TEXT" as const,
      fetchedAt: at.toISOString(), contentHash: sha256Hex(json),
    }),
    data: freeze(JSON.parse(json) as unknown),
  });
}
