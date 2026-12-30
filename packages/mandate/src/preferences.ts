import { z } from "zod";
import { StrKey } from "@stellar/stellar-sdk";
import { I128_MAX, Refusal } from "@sync-stellar/domain";

export const U32_MAX = 4294967295;
export const BPS_MAX = 10000;
/** Health factors are above 100%, so this limit is not capped at 10000 bps. */
export const HEALTH_BPS_MAX = 1_000_000;
/** The mandate contract refuses a wider price deviation (`MAX_ORACLE_DEV_BPS` in contracts/mandate). */
export const ORACLE_DEV_BPS_MAX = 1_000;

export const addressSchema = z.string().refine((s) => StrKey.isValidEd25519PublicKey(s) || StrKey.isValidContract(s), "not a G or C address");
export const contractSchema = z.string().refine((s) => StrKey.isValidContract(s), "not a contract address");

/** Canonical decimal atom string that fits i128. */
export const atomsSchema = z.string().regex(/^(0|[1-9][0-9]{0,38})$/).refine((s) => BigInt(s) <= I128_MAX, "exceeds i128");

const sources = z.array(z.string().min(1).max(128)).max(64);

/** A preference is either set with a value, or explicitly unresolved. Both carry the unit and the messages behind them. */
function field<V extends z.ZodType, U extends string>(value: V, unit: U) {
  return z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("set"), value, unit: z.literal(unit), sourceMessageIds: sources }),
    z.strictObject({ status: z.literal("unresolved"), reason: z.string().max(200), unit: z.literal(unit), sourceMessageIds: sources }),
  ]);
}

const set = <T extends z.ZodType>(item: T) => z.array(item).max(16).refine((a) => new Set(a).size === a.length, "duplicate entries");
const bps = z.number().int().min(0).max(BPS_MAX);
const seconds = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const FIELD_DEFINITIONS = {
  objective: { unit: "category", value: z.enum(["CAPITAL_PRESERVATION", "INCOME", "GROWTH"]) },
  horizonDays: { unit: "days", value: z.number().int().min(1).max(3650) },
  minLiquidBps: { unit: "bps", value: bps },
  assets: { unit: "contract_address", value: set(contractSchema).min(1) },
  protocols: { unit: "protocol_id", value: set(z.string().regex(/^[a-z0-9-]{1,32}$/)) },
  maxPoolExposureBps: { unit: "bps", value: bps },
  maxActionAtoms: { unit: "atoms", value: atomsSchema },
  maxTurnoverAtoms: { unit: "atoms", value: atomsSchema },
  turnoverPeriodSeconds: { unit: "seconds", value: seconds },
  maxCostAtoms: { unit: "atoms", value: atomsSchema },
  borrowingAllowed: { unit: "boolean", value: z.boolean() },
  debtAsset: { unit: "contract_address", value: contractSchema },
  debtCapAtoms: { unit: "atoms", value: atomsSchema },
  minHealthBps: { unit: "bps", value: z.number().int().min(BPS_MAX).max(HEALTH_BPS_MAX) },
  oracleMaxAgeSeconds: { unit: "seconds", value: seconds },
  oracleMaxDeviationBps: { unit: "bps", value: z.number().int().min(0).max(ORACLE_DEV_BPS_MAX) },
  maxExitDays: { unit: "days", value: z.number().int().min(0).max(3650) },
} as const;

export type FieldName = keyof typeof FIELD_DEFINITIONS;
export const FIELD_NAMES = Object.keys(FIELD_DEFINITIONS) as FieldName[];
/** Needed only when borrowing is permitted. */
export const DEBT_FIELDS = ["debtAsset", "debtCapAtoms", "minHealthBps"] as const satisfies readonly FieldName[];

const f = <N extends FieldName>(name: N) =>
  field(FIELD_DEFINITIONS[name].value as (typeof FIELD_DEFINITIONS)[N]["value"], FIELD_DEFINITIONS[name].unit as (typeof FIELD_DEFINITIONS)[N]["unit"]);

export const preferenceSchema = z.strictObject({
  objective: f("objective"),
  horizonDays: f("horizonDays"),
  minLiquidBps: f("minLiquidBps"),
  assets: f("assets"),
  protocols: f("protocols"),
  maxPoolExposureBps: f("maxPoolExposureBps"),
  maxActionAtoms: f("maxActionAtoms"),
  maxTurnoverAtoms: f("maxTurnoverAtoms"),
  turnoverPeriodSeconds: f("turnoverPeriodSeconds"),
  maxCostAtoms: f("maxCostAtoms"),
  borrowingAllowed: f("borrowingAllowed"),
  debtAsset: f("debtAsset"),
  debtCapAtoms: f("debtCapAtoms"),
  minHealthBps: f("minHealthBps"),
  oracleMaxAgeSeconds: f("oracleMaxAgeSeconds"),
  oracleMaxDeviationBps: f("oracleMaxDeviationBps"),
  maxExitDays: f("maxExitDays"),
});

export type Preferences = z.infer<typeof preferenceSchema>;
export type FieldValue<N extends FieldName> = z.infer<(typeof FIELD_DEFINITIONS)[N]["value"]>;

export function parsePreferences(input: unknown): Preferences {
  const parsed = preferenceSchema.safeParse(input);
  if (!parsed.success) throw new Refusal("PREFERENCES_INVALID", { field: String(parsed.error.issues[0]?.path[0] ?? "") });
  return parsed.data;
}

export function unresolvedPreferences(reason = "NOT_STATED"): Preferences {
  return parsePreferences(Object.fromEntries(FIELD_NAMES.map((name) =>
    [name, { status: "unresolved", reason, unit: FIELD_DEFINITIONS[name].unit, sourceMessageIds: [] }])));
}
