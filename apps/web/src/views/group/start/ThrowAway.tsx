/**
 * Before the first rules are in force, the contract's `pause` does one thing: the open proposal goes. It is offered here
 * in those words, to any founder, and signed through the shared approval sheet like every stop. The call names no
 * proposal, so this is its own request, held to the proposal on the screen: by the server twice, and here at the press.
 */
import { useEffect, useRef, useState } from "react";
import type { AssetTermsView } from "@sync-stellar/schemas";
import { assetApi } from "../../../lib/asset-groups-api.ts";
import { useResource } from "../../../lib/hooks.ts";
import type { Where } from "../../../lib/asset-groups-operation.ts";
import { ApprovalSheet } from "../../asset-groups/ApprovalSheet.tsx";

const WHAT = "After that nobody can use them. No money moves, and new rules can be proposed.";

export function ThrowAwayOffer({ disabled, onThrow }: { disabled: boolean; onThrow: () => void }) {
  return (
    <div className="start-away">
      <button type="button" className="start-quiet" disabled={disabled} onClick={onThrow}>Throw these rules away</button>
      <p className="start-small">{WHAT}</p>
    </div>
  );
}

export const OPENED_MEANWHILE = "The group has opened meanwhile. Nothing was sent.";
export const NOT_THAT_PROPOSAL = "These rules are not the open proposal any more. Nothing was sent.";
const PAUSED = "The group opened just before this, so it is paused now. Money can still be taken out. New signed rules start it again.";
const OPEN_NOT_PAUSED = "The group is open and not paused.";

/** Why the proposal that was on the screen can no longer be thrown away, or null. */
const moved = (terms: AssetTermsView, hash: string): string | null =>
  (terms.active ? OPENED_MEANWHILE : terms.proposal?.hash !== hash ? NOT_THAT_PROPOSAL : null);

/** What is true once the call is confirmed, read from the ledger: the contract's `pause` also pauses rules that are in force. */
function Became({ groupId, hash }: { groupId: string; hash: string }) {
  const [settled, setSettled] = useState<string | null>(null);
  const read = useResource(`became:${groupId}:${hash}`, (signal) => assetApi("assetTerms", { params: { id: groupId }, signal }), settled ? undefined : 4000);
  const terms = read.data;
  const found = terms?.active?.paused ? PAUSED
    : terms?.active ? OPEN_NOT_PAUSED
      : terms && !terms.active && terms.proposal?.hash !== hash ? "These rules are thrown away." : null;
  useEffect(() => { if (found) setSettled(found); }, [found]);
  return <>{settled ?? found ?? (read.error ? "What it changed could not be read just now." : "Reading what became of it…")}</>;
}

/** `hash` is the proposal that was on the screen at the press; `terms` what the page has read since. */
export function ThrowAwaySheet({ where, hash, terms, onReload, onClose }: {
  where: Where; hash: string; terms: AssetTermsView | null; onReload: () => void; onClose: () => void;
}) {
  const reload = useRef(onReload);
  reload.current = onReload;
  // The page reads every 15 seconds; with this open it reads sooner, so that the sheet follows.
  useEffect(() => {
    const timer = setInterval(() => reload.current(), 4000);
    return () => clearInterval(timer);
  }, []);
  return (
    <ApprovalSheet title="Throw these rules away" heading="Throw these rules away?" intent={{ kind: "PAUSE" }} where={where}
      facts={[["What happens", WHAT]]} done={<Became groupId={where.groupId} hash={hash} />} onClose={onClose}
      stale={terms ? moved(terms, hash) : null}
      still={async () => {
        try {
          const problem = moved(await assetApi("assetTerms", { params: { id: where.groupId } }), hash);
          return problem ? { problem, retryable: false } : null;
        } catch {
          return { problem: "The rules could not be read just now. Nothing was sent.", retryable: true };
        }
      }}
      privately={{ action: "discard", hash }}
      prepare={(key) => assetApi("assetDiscardTerms", { params: { id: where.groupId, hash }, body: {}, key })} />
  );
}
