import { z } from "zod";
import { Refusal, parseDecimal, USDC_STELLAR_DECIMALS } from "@sync-stellar/domain";
import { FIELD_DEFINITIONS, FIELD_NAMES, parsePreferences, unresolvedPreferences, type FieldName, type Preferences } from "./preferences.ts";

export interface SourceMessage {
  readonly id: string;
  readonly authorId: string;
  readonly text: string;
}

export interface ExtractorInfo {
  readonly kind: "model" | "rule-based";
  readonly name: string;
}

/**
 * Turns one member's messages into candidate preferences. A model implementation returns unchecked data; only
 * `extractCandidate` turns it into a candidate, and only the member can confirm a candidate.
 */
export interface PreferenceExtractor extends ExtractorInfo {
  extract(messages: readonly SourceMessage[]): Promise<unknown>;
}

export interface CandidatePreferences {
  readonly status: "CANDIDATE";
  readonly userId: string;
  readonly extractor: ExtractorInfo;
  readonly preferences: Preferences;
}

export interface ConfirmedPreferences {
  readonly status: "CONFIRMED";
  readonly userId: string;
  readonly confirmedAt: string;
  readonly extractor: ExtractorInfo;
  readonly preferences: Preferences;
}

/** Only the member's own messages are given to the extractor, and only they can be cited. */
export async function extractCandidate(extractor: PreferenceExtractor, userId: string, messages: readonly SourceMessage[]): Promise<CandidatePreferences> {
  const own = messages.filter((m) => m.authorId === userId);
  const preferences = parsePreferences(await extractor.extract(own));
  const ids = new Set(own.map((m) => m.id));
  for (const name of FIELD_NAMES) {
    const entry = preferences[name];
    if (entry.sourceMessageIds.some((id) => !ids.has(id))) throw new Refusal("SOURCE_MESSAGE_UNKNOWN", { field: name });
    if (entry.status === "set" && entry.sourceMessageIds.length === 0) throw new Refusal("SOURCE_MESSAGE_MISSING", { field: name });
  }
  return { status: "CANDIDATE", userId, extractor: { kind: extractor.kind, name: extractor.name }, preferences };
}

const editsSchema = z.record(z.string(), z.unknown());

/**
 * The member's explicit confirmation, with any corrections from the card. `userId` must come from the session.
 * Unresolved fields stay unresolved and block compilation later.
 */
export function confirmPreferences(
  candidate: CandidatePreferences, userId: string, confirmedAt: Date, edits: Partial<Preferences> = {},
): ConfirmedPreferences {
  if (userId !== candidate.userId) throw new Refusal("CONFIRMATION_NOT_OWNER");
  const preferences = parsePreferences({ ...candidate.preferences, ...editsSchema.parse(edits) });
  return { status: "CONFIRMED", userId, confirmedAt: confirmedAt.toISOString(), extractor: candidate.extractor, preferences };
}

const KEYS: Record<string, FieldName> = {
  "objective": "objective", "horizon": "horizonDays", "liquidity minimum": "minLiquidBps", "min liquid": "minLiquidBps",
  "assets": "assets", "protocols": "protocols", "max pool exposure": "maxPoolExposureBps", "max action": "maxActionAtoms",
  "max turnover": "maxTurnoverAtoms", "turnover period": "turnoverPeriodSeconds", "max cost": "maxCostAtoms",
  "borrowing": "borrowingAllowed", "debt asset": "debtAsset", "debt cap": "debtCapAtoms", "min health": "minHealthBps",
  "oracle max age": "oracleMaxAgeSeconds", "oracle max deviation": "oracleMaxDeviationBps", "max exit": "maxExitDays",
};

const UNIT_SECONDS: Record<string, number> = { second: 1, minute: 60, hour: 3600, day: 86400, week: 604800 };

/** Returns undefined for anything it cannot read exactly. */
function readValue(name: FieldName, raw: string): unknown {
  const unit = FIELD_DEFINITIONS[name].unit;
  const text = raw.trim();
  if (unit === "category") return text.toUpperCase().replace(/[ -]+/g, "_");
  if (unit === "boolean") return ({ yes: true, allowed: true, no: false, denied: false } as Record<string, boolean>)[text.toLowerCase()];
  if (unit === "days") {
    const m = /^([0-9]+) days?$/i.exec(text);
    return m ? Number(m[1]) : undefined;
  }
  if (unit === "seconds") {
    const m = /^([0-9]+) (second|minute|hour|day|week)s?$/i.exec(text);
    return m ? Number(m[1]) * UNIT_SECONDS[m[2]!.toLowerCase()]! : undefined;
  }
  if (unit === "bps") {
    const percent = /^([0-9]+(?:\.[0-9]{1,2})?) ?%$/.exec(text);
    if (percent) return Number(parseDecimal(percent[1]!, 2));
    const points = /^([0-9]+) ?bps$/i.exec(text);
    return points ? Number(points[1]) : undefined;
  }
  if (unit === "atoms") {
    const m = /^([0-9]+(?:\.[0-9]+)?) USDC$/i.exec(text);
    return m ? parseDecimal(m[1]!, USDC_STELLAR_DECIMALS).toString() : undefined;
  }
  const items = text.split(",").map((s) => s.trim()).filter(Boolean).sort();
  if (name === "debtAsset") return items.length === 1 ? items[0] : undefined;
  if (name === "protocols") return text.toLowerCase() === "none" ? [] : items.map((s) => s.toLowerCase());
  return items;
}

/**
 * Not a model and no language understanding: it reads only lines of the form "key: value" with explicit units,
 * for example "horizon: 90 days" or "max action: 100 USDC". Everything else is ignored and stays unresolved.
 */
export const ruleBasedExtractor: PreferenceExtractor = {
  kind: "rule-based",
  name: "key-value-lines/1",
  async extract(messages) {
    const found = new Map<FieldName, { values: Map<string, unknown>; unreadable: boolean; sources: Set<string> }>();
    for (const message of messages) {
      for (const line of message.text.split("\n")) {
        // Split by hand: one regex over the whole line backtracks for minutes on a message full of spaces.
        const colon = line.indexOf(":");
        const text = line.slice(colon + 1).trim();
        const key = line.slice(0, Math.max(colon, 0)).trim().toLowerCase().replace(/ +/g, " ");
        if (text === "" || !Object.hasOwn(KEYS, key)) continue;
        const name = KEYS[key]!;
        const entry = found.get(name) ?? { values: new Map<string, unknown>(), unreadable: false, sources: new Set<string>() };
        found.set(name, entry);
        entry.sources.add(message.id);
        let value: unknown;
        try { value = readValue(name, text); } catch (error) { if (!(error instanceof Refusal)) throw error; }
        if (value === undefined || !FIELD_DEFINITIONS[name].value.safeParse(value).success) entry.unreadable = true;
        else entry.values.set(JSON.stringify(value), value);
      }
    }
    const result: Record<string, unknown> = { ...unresolvedPreferences() };
    for (const [name, entry] of found) {
      const base = { unit: FIELD_DEFINITIONS[name].unit, sourceMessageIds: [...entry.sources].sort() };
      const [value] = entry.values.values();
      result[name] = entry.unreadable || entry.values.size !== 1
        ? { status: "unresolved", reason: entry.unreadable ? "UNREADABLE_VALUE" : "CONTRADICTORY_STATEMENTS", ...base }
        : { status: "set", value, ...base };
    }
    return result;
  },
};
