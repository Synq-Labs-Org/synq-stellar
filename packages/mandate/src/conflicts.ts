import { canonicalJson } from "./terms.ts";
import { DEBT_FIELDS, FIELD_NAMES, type FieldName, type FieldValue } from "./preferences.ts";
import type { ConfirmedPreferences } from "./extract.ts";

export type Conflict =
  | { readonly type: "MISSING_CONFIRMATION"; readonly members: readonly string[] }
  | { readonly type: "DUPLICATE_CONFIRMATION" | "NOT_A_MEMBER"; readonly members: readonly string[] }
  | { readonly type: "UNRESOLVED_FIELD"; readonly field: FieldName; readonly members: readonly string[] }
  | { readonly type: "INCOMPATIBLE_VALUES"; readonly field: FieldName; readonly members: readonly string[];
      readonly values: readonly { readonly userId: string; readonly value: unknown }[] }
  | { readonly type: "INCONSISTENT_LIMITS"; readonly fields: readonly FieldName[]; readonly members: readonly string[]; readonly reason: string };

/** Order-independent form of a value: allowlists are sets. */
const normal = (value: unknown): string => canonicalJson(Array.isArray(value) ? [...value].sort() : value);

/**
 * Members agree only when every one of them confirmed the same value. Nothing is averaged, and the stricter of two
 * limits is not picked for them. Results do not depend on input order.
 */
export function detectConflicts(memberIds: readonly string[], confirmed: readonly ConfirmedPreferences[]): Conflict[] {
  const conflicts: Conflict[] = [];
  const members = [...memberIds].sort();
  const byMember = new Map<string, ConfirmedPreferences>();
  const duplicates = new Set<string>();
  const strangers = new Set<string>();
  for (const entry of confirmed) {
    if (!members.includes(entry.userId)) strangers.add(entry.userId);
    else if (byMember.has(entry.userId)) duplicates.add(entry.userId);
    else byMember.set(entry.userId, entry);
  }
  if (strangers.size) conflicts.push({ type: "NOT_A_MEMBER", members: [...strangers].sort() });
  if (duplicates.size) conflicts.push({ type: "DUPLICATE_CONFIRMATION", members: [...duplicates].sort() });
  const missing = members.filter((id) => byMember.get(id)?.status !== "CONFIRMED");
  if (missing.length) conflicts.push({ type: "MISSING_CONFIRMATION", members: missing });

  const present = members.filter((id) => byMember.has(id) && !missing.includes(id));
  const valueOf = <N extends FieldName>(userId: string, name: N): FieldValue<N> | undefined => {
    const entry = byMember.get(userId)!.preferences[name];
    return entry.status === "set" ? (entry.value as FieldValue<N>) : undefined;
  };
  // Debt terms matter only if someone permits borrowing, or nobody has said either way.
  const noBorrowing = present.length > 0 && present.every((id) => valueOf(id, "borrowingAllowed") === false);

  for (const field of FIELD_NAMES) {
    if (noBorrowing && (DEBT_FIELDS as readonly FieldName[]).includes(field)) continue;
    const unresolved = present.filter((id) => valueOf(id, field) === undefined);
    if (unresolved.length) conflicts.push({ type: "UNRESOLVED_FIELD", field, members: unresolved });
    const values = present.filter((id) => !unresolved.includes(id)).map((userId) => ({ userId, value: valueOf(userId, field) as unknown }));
    if (new Set(values.map((v) => normal(v.value))).size > 1) {
      conflicts.push({ type: "INCOMPATIBLE_VALUES", field, members: values.map((v) => v.userId), values });
    }
  }

  for (const userId of present) {
    const inconsistent = (fields: FieldName[], reason: string): void => {
      conflicts.push({ type: "INCONSISTENT_LIMITS", fields, members: [userId], reason });
    };
    for (const name of ["maxActionAtoms", "maxTurnoverAtoms", "maxCostAtoms"] as const) {
      if (valueOf(userId, name) === "0") inconsistent([name], "a cap must be positive");
    }
    const action = valueOf(userId, "maxActionAtoms");
    const turnover = valueOf(userId, "maxTurnoverAtoms");
    if (action !== undefined && turnover !== undefined && BigInt(action) > BigInt(turnover)) {
      inconsistent(["maxActionAtoms", "maxTurnoverAtoms"], "one action exceeds the turnover limit for a whole period");
    }
    const horizon = valueOf(userId, "horizonDays");
    const exit = valueOf(userId, "maxExitDays");
    if (horizon !== undefined && exit !== undefined && exit > horizon) {
      inconsistent(["horizonDays", "maxExitDays"], "exit may take longer than the horizon");
    }
    const borrowing = valueOf(userId, "borrowingAllowed");
    const cap = valueOf(userId, "debtCapAtoms");
    if (borrowing === false && cap !== undefined && cap !== "0") inconsistent(["borrowingAllowed", "debtCapAtoms"], "a debt cap without permission to borrow");
    if (borrowing === true && cap === "0") inconsistent(["borrowingAllowed", "debtCapAtoms"], "borrowing permitted with a zero cap");
    const asset = valueOf(userId, "debtAsset");
    const assets = valueOf(userId, "assets");
    if (borrowing === true && asset !== undefined && assets !== undefined && !assets.includes(asset)) {
      inconsistent(["assets", "debtAsset"], "the debt asset is not on the asset allowlist");
    }
  }
  return conflicts;
}
