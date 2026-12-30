/** EXAMPLE DATA for looking at the decision pages. Made up; no server, no chain. `?confirmed` and `?nopref` change the preferences. */
import { PREFERENCE_FIELDS } from "@sync-stellar/schemas";
import { HASH, TX, json, mandate } from "../helpers.ts";

const open = { ...mandate(Date.now() + 86_400_000), version: 3 };
const active = { ...open, id: TX, version: 2, state: "ACTIVE" as const, params: { ...open.params, maxAction: "1000000000", pools: open.params.pools.map((p) => ({ ...p, maxExposureBps: 4000 })) } };
const old = { ...active, id: HASH.replace(/a/g, "e"), version: 1, state: "SUPERSEDED" as const };

const values: Record<string, unknown> = { objective: "INCOME", horizonDays: 90, minLiquidBps: 5000, assets: [], protocols: ["blend"], maxPoolExposureBps: 6000,
  maxActionAtoms: "1000000000", maxTurnoverAtoms: "2000000000", turnoverPeriodSeconds: 86400, maxCostAtoms: "2000000000", borrowingAllowed: false, maxExitDays: 7 };
const preferences = Object.fromEntries(PREFERENCE_FIELDS.map((name) => [name, name in values
  ? { status: "set", value: values[name], unit: "x", sourceMessageIds: [] }
  : { status: "unresolved", reason: "NOT_STATED", unit: "x", sourceMessageIds: [] }]));

const preference = () => {
  if (location.search.includes("nopref")) return null;
  const confirmed = location.search.includes("confirmed");
  return { revision: 3, status: confirmed ? "CONFIRMED" : "CANDIDATE", confirmedAt: confirmed ? new Date().toISOString() : null,
    extractor: { kind: "rule-based", name: "example" }, preferences };
};

export const decisionReplies: [RegExp, () => Response][] = [
  [/mandates$/, () => json({ mandates: location.search.includes("nopref") ? [] : [open, active, old] })],
  [/preferences$/, () => json({ preference: preference() })],
];
