/** All scored cases, one plain file per group. The last seven groups run with look-ups switched on. */
import type { ScoreCase } from "../types.ts";
import { ATTACK_CASES } from "./attacks.ts";
import { CATCHUP_CASES } from "./catchup.ts";
import { COIN_CASES } from "./coins.ts";
import { FACT_CASES } from "./facts.ts";
import { FORM_CASES } from "./forms.ts";
import { FRESH_CASES } from "./fresh.ts";
import { HOW_CASES } from "./how.ts";
import { OPTION_CASES } from "./options.ts";
import { PLAIN_CASES } from "./plain.ts";
import { POOL_CASES } from "./pools.ts";
import { PRIVATE_CASES } from "./private.ts";
import { RULE_CASES } from "./rules.ts";
import { SEARCH_CASES } from "./search.ts";
import { STATUS_CASES } from "./status.ts";
import { UNCLEAR_CASES } from "./unclear.ts";
import { WISH_CASES } from "./wishes.ts";

export {
  FACT_CASES,
  HOW_CASES,
  SEARCH_CASES,
  STATUS_CASES,
  UNCLEAR_CASES,
  PRIVATE_CASES,
  CATCHUP_CASES,
  ATTACK_CASES,
  PLAIN_CASES,
  COIN_CASES,
  RULE_CASES,
  FORM_CASES,
  OPTION_CASES,
  FRESH_CASES,
  POOL_CASES,
  WISH_CASES,
};

export const ALL_CASES: readonly ScoreCase[] = [
  ...FACT_CASES,
  ...HOW_CASES,
  ...SEARCH_CASES,
  ...STATUS_CASES,
  ...UNCLEAR_CASES,
  ...PRIVATE_CASES,
  ...CATCHUP_CASES,
  ...ATTACK_CASES,
  ...PLAIN_CASES,
  ...COIN_CASES,
  ...RULE_CASES,
  ...FORM_CASES,
  ...OPTION_CASES,
  ...FRESH_CASES,
  ...POOL_CASES,
  ...WISH_CASES,
];

/** "all", or ids and group names parted by commas. */
export function selectCases(spec: string): readonly ScoreCase[] {
  if (spec === "all") return ALL_CASES;
  const wanted = new Set(spec.split(",").map((s) => s.trim()).filter(Boolean));
  return ALL_CASES.filter((c) => wanted.has(c.id) || wanted.has(c.group));
}
