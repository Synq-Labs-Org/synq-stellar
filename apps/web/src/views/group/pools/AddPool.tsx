/** Asks for new rules that add a second pool. The server drafts them; the member reads and signs them like any rules. */
import type { AssetTermsDto } from "@sync-stellar/schemas";
import { ApiFailure } from "../../../lib/api.ts";
import { assetApi } from "../../../lib/asset-groups-api.ts";
import type { Edited } from "../../../lib/asset-groups-rules.ts";
import { useResource } from "../../../lib/hooks.ts";
import { Pill } from "../../../ui/components.tsx";
import { draftAdds, poolName, splitEdited } from "./words.ts";
import "./pools.css";

export function AddPool({ groupId, active, now, again, onPropose }: {
  groupId: string; active: AssetTermsDto; now: number;
  /** The last rules that would have added a pool ran out of time. */
  again: boolean;
  onPropose: (edited: Edited) => void;
}) {
  const draft = useResource(`split-draft:${groupId}:${active.hash}`, (signal) => assetApi("assetSplitDraft", { params: { id: groupId }, signal }), 60_000);
  if (draft.error instanceof ApiFailure && draft.error.field === "pool_limit") {
    return <p className="muted pools-ask">A second pool needs more room than your rules give one pool. Change the rules first.</p>;
  }
  // Nothing to add, or not read: nothing is offered.
  if (!draft.data || draft.error !== null) return null;
  const adds = draftAdds(draft.data, active);
  if (!adds.length) return null;
  return (
    <div className="pools-ask">
      <p className="muted">Lending can be spread over two pools. Every member signs first. No money moves now.</p>
      <Pill kind="sur" onClick={() => onPropose(splitEdited(draft.data!, active, now))}>{again ? "Ask again" : "Add a second lending pool"}</Pill>
      <p className="muted">It would add {adds.map(poolName).join(" and ")}.</p>
    </div>
  );
}
