/**
 * The rules form opened from a card. The values are the server's reading of the person's own words, made by the form's
 * own `fillRules` onto the rules in force; anything that does not fit fills nothing. Nothing here proposes or signs.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { AssetTermsDto, DraftRuleField } from "@sync-stellar/schemas";
import { draftFrom, fillRules, type Draft } from "./asset-groups-rules.ts";
import type { Mode } from "./asset-groups.ts";
import { useFilling, type Applied, type DraftRead, type FillNote, type OpenDraft } from "./draft.ts";

export interface RulesFilled {
  draft: OpenDraft<"RULES">;
  /** The form as it was filled, to tell what is still as written. */
  values: Draft;
  /** The hash of the rules in force it was filled onto. */
  hash: string | null;
}
export interface RulesAsked { note: FillNote; filled: RulesFilled | null }

const target = (of: { rule: string; coin?: string | null; pool?: string | null }): string => `${of.rule} ${of.coin ?? ""} ${of.pool ?? ""}`;

/** Each change is one filled field's and the other way round, and each filled field holds the person's own words. */
function spokenFor(draft: OpenDraft<"RULES">): boolean {
  const filled: DraftRuleField[] = draft.fields.filter((f) => f.filled);
  const [changes, fields] = [draft.changes.map(target).sort(), filled.map(target).sort()];
  return new Set(changes).size === changes.length && JSON.stringify(changes) === JSON.stringify(fields)
    && filled.every((f) => f.said.some((s) => s.who === "YOU"));
}

export function useRulesFill({ read, groupId, mode, from, now, put }: {
  read: DraftRead; groupId: string; mode: Mode; from: AssetTermsDto | null; now: number;
  /** Puts values into the form, as the form holds them. */
  put: (values: Draft) => void;
}): { asked: RulesAsked; touched: () => void } {
  const [filled, setFilled] = useState<RulesFilled | null>(null);
  const [stale, setStale] = useState<"changed" | "moved" | null>(null);
  const dirty = useRef(false);
  const hash = from?.hash ?? null;

  function apply(draft: OpenDraft<"RULES">): Applied {
    if (draft.rulesHash !== hash) return "changed";
    if (!spokenFor(draft)) return "failed";
    let values: Draft;
    try {
      values = fillRules({ mode, terms: from, now }, draft.changes).draft;
    } catch {
      return "failed";
    }
    put(values);
    setFilled({ draft, values, hash });
    const count = draft.fields.filter((f) => f.filled).length;
    return count === 0 ? "nothing" : count < draft.fields.length || draft.byHand.length > 0 ? "partly" : "filled";
  }
  const { note, touched } = useFilling({ read, kind: "RULES", groupId, apply });

  // Other rules took force while the filled form was open. Untouched, it starts again from them; typed over, it says so.
  useEffect(() => {
    if (!filled || filled.hash === hash || stale) return;
    if (dirty.current) return setStale("moved");
    put(draftFrom(from));
    setFilled(null);
    setStale("changed");
  }, [hash, filled]);

  return {
    asked: { note: stale ? { state: stale } : note, filled },
    touched: useCallback(() => { dirty.current = true; touched(); }, [touched]),
  };
}
