/** Numbers the asker typed become facts ("you wrote"), so that an answer can repeat them. */
import { parseDecimal } from "@sync-stellar/domain";
import { COIN_DECIMALS, type Coin, type FactValue } from "../shapes/index.ts";
import type { TurnNames } from "./names.ts";

/** A number with its percent sign or coin. "1,000", "2k" and numbers inside words are left alone. */
const NUMBER = /(?<![\p{L}\p{N}_.,])(\d{1,9}(?:\.\d{1,7})?)(\s?%|\s(?:usdc|xlm)(?![\p{L}\p{N}]))?(?![\p{L}\p{N}_]|[.,]\d)/giu;
const MOST = 8;

export function askerFacts(question: string, names: TurnNames, now: string, assets: Partial<Record<Coin, string>>) {
  return [...question.matchAll(NUMBER)].slice(0, MOST).flatMap((m) => {
    const digits = m[1]!;
    const after = m[2]?.trim().toUpperCase();
    let value: FactValue;
    let assetId: string | null = null;
    if (after === "%") {
      const bps = Math.round(Number(digits) * 100);
      if (bps > 1_000_000 || !/^\d+(\.\d{1,2})?$/.test(digits)) return [];
      value = { kind: "PERCENT", bps };
    } else if (after !== undefined) {
      assetId = assets[after as Coin] ?? null;
      if (assetId === null) return [];
      value = { kind: "MONEY", atoms: parseDecimal(digits, COIN_DECIMALS).toString() };
    } else if (digits.includes(".")) return [];
    else value = { kind: "COUNT", count: Number(digits) };
    return [names.fact({ label: "YOU_WROTE", assetId, person: null, source: "ASKER", readAt: now, ledger: null, state: "OK", value })];
  });
}
