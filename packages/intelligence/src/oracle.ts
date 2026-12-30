import { Refusal } from "@sync-stellar/domain";
import type { OracleCode } from "@sync-stellar/kernel";
import { z } from "zod";
import type { Observation } from "./snapshot.ts";

export const GuardConfigSchema = z.strictObject({
  /** Observation id, for example "price:USDC/USD". */
  id: z.string().min(1),
  /** Quote unit every feed must report, for example "USD". */
  unit: z.string().min(1),
  /** Pinned feed identity and precision. Anything else is refused. */
  sources: z.array(z.strictObject({ source: z.string().min(1), contract: z.string().min(1), decimals: z.number().int().min(0).max(38) })),
  maxAge: z.bigint().min(0n),
  maxDevBps: z.number().int().min(0).max(10_000),
  maxFutureSkew: z.bigint().min(0n),
  /** At least two: a single feed never authorizes new exposure. */
  minSources: z.number().int().min(2),
  peg: z.strictObject({ atoms: z.bigint().positive(), decimals: z.number().int().min(0).max(38), maxDevBps: z.number().int().min(0).max(10_000) }).nullable(),
});
export type GuardConfig = Readonly<z.infer<typeof GuardConfigSchema>>;

export type GuardResult =
  | {
    readonly code: "OK";
    /** Range of the agreeing feeds at `decimals`. No average is produced; callers take the conservative end. */
    readonly low: bigint; readonly high: bigint; readonly decimals: number; readonly oldestFeedTime: bigint;
  }
  | { readonly code: Exclude<OracleCode, "OK">; readonly sources: readonly string[] };

const abs = (x: bigint): bigint => (x < 0n ? -x : x);

/**
 * Precedence: an invalid price from any feed refuses outright. Stale feeds are excluded; if too few independent
 * feeds remain the answer is STALE_ORACLE or MISSING_FEED. Then pairwise deviation, then the peg.
 */
export function guardPrice(observations: readonly Observation[], config: GuardConfig, now: bigint): GuardResult {
  const parsed = GuardConfigSchema.safeParse(config);
  if (!parsed.success) throw new Refusal("GUARD_CONFIG_INVALID", { field: parsed.error.issues[0]?.path.join(".") ?? "" });

  const invalid: string[] = [];
  const stale: string[] = [];
  const divergent: string[] = [];
  const usable: { o: Observation; value: bigint; feedTime: bigint }[] = [];
  for (const o of observations.filter((x) => x.id === config.id)) {
    if (o.quality === "MISSING") continue;
    const pinned = config.sources.find((s) => s.source === o.source && s.contract === o.contract);
    if (o.quality === "STALE") stale.push(o.source);
    else if (o.quality === "DIVERGENT") divergent.push(o.source);
    else if (o.quality !== "OK" || o.kind !== "PRICE" || !pinned || pinned.decimals !== o.decimals || o.unit !== config.unit
      || o.value === null || o.value <= 0n || o.feedTime === null || o.feedTime === 0n
      || o.feedTime > now + config.maxFutureSkew || o.observedAt > now + config.maxFutureSkew) invalid.push(o.source);
    else if (now - o.feedTime > config.maxAge) stale.push(o.source);
    else usable.push({ o, value: o.value, feedTime: o.feedTime });
  }
  const refuse = (code: Exclude<OracleCode, "OK">, sources: string[]): GuardResult => ({ code, sources: sources.sort() });

  if (invalid.length > 0) return refuse("INVALID_PRICE", invalid);
  // Independence needs distinct providers and distinct contracts.
  const independent = Math.min(new Set(usable.map((u) => u.o.source)).size, new Set(usable.map((u) => u.o.contract)).size);
  if (divergent.length > 0) return refuse("ORACLE_DIVERGENCE", divergent);
  if (independent < config.minSources) {
    return stale.length > 0 ? refuse("STALE_ORACLE", stale) : refuse("MISSING_FEED", usable.map((u) => u.o.source));
  }

  const decimals = Math.max(...usable.map((u) => u.o.decimals), config.peg?.decimals ?? 0);
  const scale = (v: bigint, from: number): bigint => v * 10n ** BigInt(decimals - from);
  const prices = usable.map((u) => scale(u.value, u.o.decimals));
  const low = prices.reduce((a, b) => (b < a ? b : a));
  const high = prices.reduce((a, b) => (b > a ? b : a));
  // The widest pair relative to the smaller price bounds every other pair.
  if ((high - low) * 10_000n > BigInt(config.maxDevBps) * low) return refuse("ORACLE_DIVERGENCE", usable.map((u) => u.o.source));
  if (config.peg) {
    const target = scale(config.peg.atoms, config.peg.decimals);
    const off = usable.filter((u) => abs(scale(u.value, u.o.decimals) - target) * 10_000n > BigInt(config.peg!.maxDevBps) * target);
    if (off.length > 0) return refuse("DEPEG_GUARD", off.map((u) => u.o.source));
  }
  const oldestFeedTime = usable.reduce((a, u) => (u.feedTime < a ? u.feedTime : a), usable[0]!.feedTime);
  return { code: "OK", low, high, decimals, oldestFeedTime };
}
