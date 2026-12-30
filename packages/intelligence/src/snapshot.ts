import { I128_MAX, Refusal } from "@sync-stellar/domain";
import { canonical, sha256Hex } from "@sync-stellar/kernel";
import { z } from "zod";

export const SNAPSHOT_SCHEMA_VERSION = 1;

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const u64 = z.bigint().min(0n).max((1n << 64n) - 1n);
const ledger = z.number().int().min(1).max(0xffffffff);
const name = z.string().min(1).max(200);

export const ObservationSchema = z.strictObject({
  /** What is measured, for example "price:USDC/USD". */
  id: name,
  kind: z.enum(["PRICE", "RATE", "LIQUIDITY", "POSITION", "CONTRACT", "STATUS"]),
  source: name,
  contract: z.string().regex(/^C[A-Z2-7]{55}$/),
  /** null only for a built-in contract, which has no wasm. */
  wasmHash: hex32.nullable(),
  unit: name,
  decimals: z.number().int().min(0).max(38),
  /**
   * Signed so that a negative price is recorded and then refused, not hidden. null when nothing was read.
   * A STATUS is 1 when the contract takes new money, anything else when it does not.
   */
  value: z.bigint().min(-I128_MAX).max(I128_MAX).nullable(),
  ledger,
  observedAt: u64,
  feedTime: u64.nullable(),
  /** sha256 of the raw response. */
  digest: hex32,
  quality: z.enum(["OK", "MISSING", "STALE", "INVALID", "DIVERGENT"]),
});
export type Observation = Readonly<z.infer<typeof ObservationSchema>>;

const InputSchema = z.strictObject({
  networkId: hex32,
  /** Observation ids that were expected, whether or not they were obtained. */
  required: z.array(name),
  observations: z.array(ObservationSchema).min(1),
});
export type SnapshotInput = z.input<typeof InputSchema>;

export interface MarketSnapshot {
  readonly schemaVersion: 1;
  readonly networkId: string;
  readonly ledgerFrom: number;
  readonly ledgerTo: number;
  readonly observations: readonly Observation[];
  readonly coverage: { readonly required: readonly string[]; readonly missing: readonly string[] };
  readonly qualityFlags: readonly string[];
  readonly hash: string;
}

function freeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The result depends only on the set of observations, never on their order. */
export function buildSnapshot(input: SnapshotInput, limits: { readonly maxLedgerSpread: number }): MarketSnapshot {
  const parsed = InputSchema.safeParse(input);
  if (!parsed.success) throw new Refusal("SNAPSHOT_INVALID", { field: parsed.error.issues[0]?.path.join(".") ?? "" });
  const { networkId } = parsed.data;
  const observations = [...parsed.data.observations].sort((a, b) =>
    byText(a.id, b.id) || byText(a.source, b.source) || byText(a.contract, b.contract));

  const seen = new Set<string>();
  const wasm = new Map<string, string | null>();
  for (const o of observations) {
    const key = canonical([o.id, o.source, o.contract]);
    if (seen.has(key)) throw new Refusal("SNAPSHOT_DUPLICATE_OBSERVATION", { id: o.id, source: o.source });
    seen.add(key);
    if (wasm.has(o.contract) && wasm.get(o.contract) !== o.wasmHash) {
      throw new Refusal("SNAPSHOT_WASM_CONFLICT", { contract: o.contract });
    }
    wasm.set(o.contract, o.wasmHash);
  }

  const ledgers = observations.map((o) => o.ledger);
  const ledgerFrom = ledgers.reduce((a, b) => Math.min(a, b));
  const ledgerTo = ledgers.reduce((a, b) => Math.max(a, b));
  if (!Number.isSafeInteger(limits.maxLedgerSpread) || ledgerTo - ledgerFrom > limits.maxLedgerSpread) {
    throw new Refusal("SNAPSHOT_LEDGER_SPREAD", { from: String(ledgerFrom), to: String(ledgerTo) });
  }

  const required = [...new Set(parsed.data.required)].sort(byText);
  const obtained = new Set(observations.filter((o) => o.value !== null && o.quality === "OK").map((o) => o.id));
  // A CONTRACT observation carries identity only, so it needs no value. It fills a "contract:" id and no other,
  // or anything asked for could be relabelled one and count as obtained with no value.
  for (const o of observations) if (o.kind === "CONTRACT" && o.quality === "OK" && o.id.startsWith("contract:")) obtained.add(o.id);
  const missing = required.filter((id) => !obtained.has(id));
  const flags = new Set<string>(observations.filter((o) => o.quality !== "OK").map((o) => o.quality));
  if (missing.length > 0) flags.add("PARTIAL_COVERAGE");

  const content = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION as 1, networkId, ledgerFrom, ledgerTo, observations,
    coverage: { required, missing }, qualityFlags: [...flags].sort(byText),
  };
  return freeze({ ...content, hash: sha256Hex(canonical(content)) });
}

/** The exact bytes that were hashed. */
export function serializeSnapshot(snapshot: MarketSnapshot): string {
  return canonical(Object.fromEntries(Object.entries(snapshot).filter(([key]) => key !== "hash")));
}

const BIG_FIELDS = new Set(["value", "observedAt", "feedTime"]);

/** Replay: rebuilds from stored bytes and refuses anything that does not reproduce them exactly. */
export function replaySnapshot(bytes: string, expectedHash: string): MarketSnapshot {
  if (sha256Hex(bytes) !== expectedHash) throw new Refusal("SNAPSHOT_HASH_MISMATCH");
  let snapshot: MarketSnapshot;
  try {
    const stored = JSON.parse(bytes, (key, v: unknown) =>
      (BIG_FIELDS.has(key) && typeof v === "string" ? BigInt(v) : v)) as MarketSnapshot;
    snapshot = buildSnapshot(
      { networkId: stored.networkId, required: [...stored.coverage.required], observations: [...stored.observations] },
      { maxLedgerSpread: stored.ledgerTo - stored.ledgerFrom },
    );
  } catch {
    throw new Refusal("SNAPSHOT_INVALID");
  }
  if (serializeSnapshot(snapshot) !== bytes) throw new Refusal("SNAPSHOT_HASH_MISMATCH");
  return snapshot;
}
