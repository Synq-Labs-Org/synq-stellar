/** How each preference field is labelled, shown and entered. The server validates the values. */
import { PREFERENCE_FIELDS, type PreferenceRecord } from "@sync-stellar/schemas";
import { formatAtoms, parseDecimal, percent, usdc, USDC_DECIMALS } from "./amount.ts";

export type FieldName = (typeof PREFERENCE_FIELDS)[number];
type Input = "objective" | "integer" | "percent" | "usdc" | "boolean" | "list" | "single";
export type Preference = PreferenceRecord["preferences"][string];

export const FIELDS: Record<FieldName, { label: string; input: Input; unit: string; key: string }> = {
  objective: { label: "Objective", input: "objective", unit: "category", key: "objective: income" },
  horizonDays: { label: "Horizon (days)", input: "integer", unit: "days", key: "horizon: 90 days" },
  minLiquidBps: { label: "Kept liquid, at least (%)", input: "percent", unit: "bps", key: "min liquid: 20%" },
  assets: { label: "Allowed asset contracts", input: "list", unit: "contract_address", key: "assets: <contract>" },
  protocols: { label: "Allowed protocols", input: "list", unit: "protocol_id", key: "protocols: blend" },
  maxPoolExposureBps: { label: "Most in one pool (%)", input: "percent", unit: "bps", key: "max pool exposure: 50%" },
  maxActionAtoms: { label: "Largest single action (USDC)", input: "usdc", unit: "atoms", key: "max action: 100 USDC" },
  maxTurnoverAtoms: { label: "Spend limit per period (USDC)", input: "usdc", unit: "atoms", key: "max turnover: 500 USDC" },
  turnoverPeriodSeconds: { label: "Spend period (seconds)", input: "integer", unit: "seconds", key: "turnover period: 1 day" },
  maxCostAtoms: { label: "Agent budget (USDC)", input: "usdc", unit: "atoms", key: "max cost: 5 USDC" },
  borrowingAllowed: { label: "Borrowing allowed", input: "boolean", unit: "boolean", key: "borrowing: no" },
  debtAsset: { label: "Debt asset contract", input: "single", unit: "contract_address", key: "debt asset: <contract>" },
  debtCapAtoms: { label: "Debt cap (USDC)", input: "usdc", unit: "atoms", key: "debt cap: 0 USDC" },
  minHealthBps: { label: "Minimum health (%)", input: "percent", unit: "bps", key: "min health: 150%" },
  oracleMaxAgeSeconds: { label: "Price age limit (seconds)", input: "integer", unit: "seconds", key: "oracle max age: 5 minutes" },
  oracleMaxDeviationBps: { label: "Price deviation limit (%)", input: "percent", unit: "bps", key: "oracle max deviation: 2%" },
  maxExitDays: { label: "Longest exit (days)", input: "integer", unit: "days", key: "max exit: 7 days" },
};

export const fieldLabel = (name: string): string => FIELDS[name as FieldName]?.label ?? name;

export function showValue(name: string, value: unknown): string {
  const input = FIELDS[name as FieldName]?.input;
  if (input === "percent" && typeof value === "number") return percent(value);
  if (input === "usdc" && typeof value === "string" && /^[0-9]+$/.test(value)) return usdc(value);
  if (input === "boolean") return value === true ? "Yes" : "No";
  if (Array.isArray(value)) return value.length ? value.join(", ") : "none";
  return String(value);
}

/** The editable text for a value. */
export function inputText(name: FieldName, value: unknown): string {
  const { input } = FIELDS[name];
  if (input === "percent" && typeof value === "number") return formatAtoms(BigInt(value), 2);
  if (input === "usdc" && typeof value === "string") return formatAtoms(value, USDC_DECIMALS);
  if (input === "boolean") return value === true ? "yes" : "no";
  if (Array.isArray(value)) return value.length ? value.join(", ") : "none";
  return String(value);
}

/** Undefined when the text is not an exact value for the field. */
export function readInput(name: FieldName, text: string): string | number | boolean | string[] | undefined {
  const value = text.trim();
  switch (FIELDS[name].input) {
    case "integer": return /^(0|[1-9][0-9]{0,14})$/.test(value) ? Number(value) : undefined;
    case "percent": { const bps = parseDecimal(value, 2); return bps === null || bps > 1_000_000n ? undefined : Number(bps); }
    case "usdc": return parseDecimal(value, USDC_DECIMALS)?.toString();
    case "boolean": return value === "yes" ? true : value === "no" ? false : undefined;
    case "list": return value.toLowerCase() === "none" ? [] : value ? value.split(/[\s,]+/).filter(Boolean) : undefined;
    default: return value || undefined;
  }
}
