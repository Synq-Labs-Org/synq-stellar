/**
 * Paid content is data. It is accepted only if it is exactly a replayable market snapshot whose every string is an
 * identifier; anything else is quarantined. Nothing here can move money: the only outputs are numbers and names.
 */
import { createHash } from "node:crypto";
import { replaySnapshot, type MarketSnapshot, type Observation } from "@sync-stellar/intelligence";
import { z } from "zod";

export const OBSERVATIONS_SCHEMA = "sync.research.observations.v1";
export const MAX_CONTENT_BYTES = 128_000;

const Envelope = z.strictObject({
  schema: z.literal(OBSERVATIONS_SCHEMA),
  developerRun: z.boolean(),
  snapshot: z.string().max(100_000),
  snapshotHash: z.string().regex(/^[0-9a-f]{64}$/),
});

/** No spaces, so no sentence fits in any field. */
const TOKEN = /^[A-Za-z0-9:_./-]{1,80}$/;

export type Delivery =
  | { readonly status: "ACCEPTED"; readonly snapshot: MarketSnapshot; readonly developerRun: boolean; readonly sha256: string }
  | { readonly status: "QUARANTINED"; readonly reason: string; readonly sha256: string; readonly bytes: Uint8Array };

export interface ContentExpectation {
  readonly networkId: string;
  readonly requiredIds: readonly string[];
  /** What the buyer says each required id is: the provider's own label does not decide. An id left out is never usable. */
  readonly kinds: Readonly<Record<string, Observation["kind"]>>;
  /** The oldest data the buyer pays for, in seconds. */
  readonly maxAge: bigint;
  /** The buyer's clock, in seconds since 1970. */
  readonly now?: bigint;
}

/** Seconds a provider's clock may run ahead of the buyer's. */
const FUTURE_SKEW = 60n;

export function contentHash(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

export function inspectContent(body: Uint8Array, contentType: string, expect: ContentExpectation): Delivery {
  const sha256 = contentHash(body);
  const quarantine = (reason: string): Delivery => ({ status: "QUARANTINED", reason, sha256, bytes: body });
  if (contentType.split(";")[0]?.trim().toLowerCase() !== "application/json") return quarantine("CONTENT_TYPE");
  if (body.byteLength > MAX_CONTENT_BYTES) return quarantine("TOO_LARGE");
  let parsed: z.infer<typeof Envelope>;
  try {
    const result = Envelope.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
    if (!result.success) return quarantine("SCHEMA");
    parsed = result.data;
  } catch {
    return quarantine("NOT_JSON");
  }
  let snapshot: MarketSnapshot;
  try {
    snapshot = replaySnapshot(parsed.snapshot, parsed.snapshotHash);
  } catch {
    return quarantine("SNAPSHOT");
  }
  const names = [
    ...snapshot.observations.flatMap((o) => [o.id, o.source, o.unit]),
    ...snapshot.coverage.required, ...snapshot.coverage.missing, ...snapshot.qualityFlags,
  ];
  if (!names.every((n) => TOKEN.test(n))) return quarantine("FREE_TEXT");
  if (snapshot.networkId !== expect.networkId) return quarantine("NETWORK");
  // Listed is not enough: it must be usable, and recent. A contract observation carries identity only, so it needs no value.
  const now = expect.now ?? BigInt(Math.floor(Date.now() / 1000));
  const recent = (time: bigint) => time >= now - expect.maxAge && time <= now + FUTURE_SKEW;
  const usable = (id: string) => snapshot.observations.some((o) =>
    Object.hasOwn(expect.kinds, id) && o.id === id && o.kind === expect.kinds[id] && o.quality === "OK" && recent(o.observedAt)
    // A price also says when the feed set it, and is above zero.
    && (o.feedTime === null ? o.kind !== "PRICE" : recent(o.feedTime))
    && (o.kind === "PRICE" ? o.value !== null && o.value > 0n : o.kind === "CONTRACT" || o.value !== null));
  if (!expect.requiredIds.every(usable)) return quarantine("INCOMPLETE");
  return { status: "ACCEPTED", snapshot, developerRun: parsed.developerRun, sha256 };
}
