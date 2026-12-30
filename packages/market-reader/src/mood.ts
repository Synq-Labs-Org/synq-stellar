/**
 * Alternative.me Bitcoin fear & greed index reader.
 * Keeps ONLY the whole number 0-100 and the UTC day. Their classification words are thrown away.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { safeFetchJson, type SafeFetchOptions } from "./hosts.ts";

export interface MoodDayRow {
  readonly day: string; // YYYY-MM-DD UTC
  readonly value: number; // integer 0..100
  readonly source: "alternative.me";
  readonly rawHash: string;
}

const MoodEntrySchema = z.object({
  value: z.string().regex(/^(100|[1-9]?\d)$/),
  timestamp: z.string().regex(/^\d{1,10}$/),
});

const MoodResponseSchema = z.object({
  data: z.array(MoodEntrySchema).min(1),
});

export function parseMoodResponse(raw: unknown): readonly MoodDayRow[] {
  const parsed = MoodResponseSchema.parse(raw);
  const byDay = new Map<string, MoodDayRow>();
  for (const entry of parsed.data) {
    const value = Number(entry.value);
    if (!Number.isInteger(value) || value < 0 || value > 100) continue;
    const tsSecs = BigInt(entry.timestamp);
    if (tsSecs <= 0n) continue;
    const day = new Date(Number(tsSecs) * 1000).toISOString().slice(0, 10);
    // Explicitly discard value_classification and any other prose from the response.
    const rawHash = createHash("sha256").update(`alternative.me:${day}:${value}`).digest("hex");
    if (!byDay.has(day)) byDay.set(day, { day, value, source: "alternative.me", rawHash });
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

export async function fetchMoodDays(limit = 5, options: SafeFetchOptions = {}): Promise<readonly MoodDayRow[]> {
  const bounded = Math.min(Math.max(Math.trunc(limit), 1), 4000);
  const raw = await safeFetchJson(`https://api.alternative.me/fng/?limit=${bounded}`, options);
  return parseMoodResponse(raw);
}

/** Mood is stale once its day is more than 2 calendar days behind the ledger UTC day (48 h). */
export function isMoodStale(day: string, ledgerDay: string): boolean {
  const a = Date.parse(`${day}T00:00:00.000Z`);
  const b = Date.parse(`${ledgerDay}T00:00:00.000Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return true;
  return b - a > 2 * 86_400_000;
}
