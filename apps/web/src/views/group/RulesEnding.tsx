/** Says in a group that its rules are about to end, or have. Words only: nothing here is signed or decided. */
import type { ChatEvent, Mandate } from "@sync-stellar/schemas";
import { api } from "../../lib/api.ts";
import { assetApi } from "../../lib/asset-groups-api.ts";
import { rulesEnding } from "../../lib/asset-groups-rules.ts";
import { useNow, useResource } from "../../lib/hooks.ts";
import { Notice } from "../../ui/components.tsx";

/**
 * When an earlier group's rules in force end, in seconds, or null. A lapsed proposal is EXPIRED too, so an ended
 * version counts only if the group was told it became active.
 */
export function rulesInForce(mandates: readonly Mandate[], events: readonly ChatEvent[]): number | null {
  const active = new Set(events.flatMap((e) => (e.kind === "MANDATE_ACTIVE" ? [(e.payload as { mandateHash?: unknown }).mandateHash] : [])));
  const found = [...mandates].sort((a, b) => b.version - a.version)
    .find((m) => m.state === "ACTIVE" || m.state === "PAUSED" || (m.state === "EXPIRED" && active.has(m.id)));
  return found ? Number(found.params.expiresAt) : null;
}

export function RulesEnding({ groupId, coins, events }: { groupId: string; coins: boolean; events: readonly ChatEvent[] }) {
  // A failed read says nothing: the rules' own page says what cannot be read.
  const terms = useResource(`rules-ending:${groupId}:${coins}`, async (signal) => (coins
    ? { terms: await assetApi("assetTerms", { params: { id: groupId }, signal }) }
    : { mandates: (await api("listMandates", { params: { id: groupId }, signal })).mandates }), 60_000);
  const now = useNow(60_000);
  const active = terms.data?.terms?.active;
  const ends = active ? Date.parse(active.expiresAt) / 1000 : terms.data?.mandates ? rulesInForce(terms.data.mandates, events) : null;
  const line = ends === null ? null : rulesEnding(ends, now, coins);
  return line ? <Notice tone="warn">{line}</Notice> : null;
}
