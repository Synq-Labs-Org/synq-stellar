/**
 * A proposal that was sent and that the ledger does not list yet, read from the operations kept in this tab. It is what
 * keeps the maker from proposing twice, and what says which listed proposal is the one they just made.
 */
import { useEffect, useState } from "react";
import type { AssetOperation } from "@sync-stellar/schemas";
import { assetApi } from "../../../lib/asset-groups-api.ts";
import { track, useOperations, unresolved, type TrackedOperation } from "../../../lib/operations.ts";
import { sha256Hex } from "../../../lib/asset-groups-terms.ts";
import { fromBase64Url } from "../../../lib/signing.ts";
import { useOutcome } from "../../asset-groups/useApproval.ts";

export const PROPOSE_TITLE = "Propose the first rules";
/** After the ledger took it, how long the list may take to show it. */
const LISTING_MS = 300_000;

export interface Made { operationId: string; hash: string; listed?: boolean }
const key = (groupId: string) => `sync.proposed:${groupId}`;
function readMade(groupId: string): Made | null {
  try { return JSON.parse(sessionStorage.getItem(key(groupId)) ?? "null") as Made | null; } catch { return null; }
}
function keep(groupId: string, made: Made): void {
  try { sessionStorage.setItem(key(groupId), JSON.stringify(made)); } catch { /* memory only */ }
}

/** The hash the ledger will list these rules under, read from the bytes in the prepared call. */
export async function proposedHash(operation: AssetOperation): Promise<string | null> {
  try {
    const value = operation.invocation.args[1]!.value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return await sha256Hex(fromBase64Url(value));
  } catch { return null; }
}

export function useSentProposal(groupId: string, { listed, active, now }: { listed: string | null; active: boolean; now: number }) {
  const operations = useOperations(groupId);
  const [made, setMade] = useState(() => readMade(groupId));
  const [ignored, setIgnored] = useState("");
  const record = operations.filter((o) => o.subject === PROPOSE_TITLE).sort((a, b) => b.at.localeCompare(a.at))[0] ?? null;
  const mine = record && made?.operationId === record.operationId ? made : null;
  const there = mine ? !!mine.listed || listed === mine.hash : !!listed;
  useEffect(() => {
    if (!mine || mine.listed || listed !== mine.hash) return;
    keep(groupId, { ...mine, listed: true });
    setMade({ ...mine, listed: true });
  }, [listed, mine?.hash]);
  // The ledger has taken it and the page does not list it. It is asked once more, with a reading made after that: if it
  // lists another proposal or none, this one was thrown away or replaced, and is on no way any more.
  const [over, setOver] = useState("");
  const asking = !!record && !!mine && !there && !active && over !== record.operationId && record.transaction?.finality === "CONFIRMED" ? mine : null;
  useEffect(() => {
    if (!asking) return;
    const abort = new AbortController();
    const ask = () => void assetApi("assetTerms", { params: { id: groupId }, signal: abort.signal }).then((terms) => {
      if (!abort.signal.aborted && !terms.active && terms.proposal?.hash !== asking.hash) setOver(asking.operationId);
    }).catch(() => undefined);
    ask();
    const timer = setInterval(ask, 4000);
    return () => { abort.abort(); clearInterval(timer); };
  }, [asking?.operationId]);
  const thrown = !!record && operations.some((o) => (o.kind as string) === "PAUSE" && o.at >= record.at && o.transaction?.finality === "CONFIRMED");
  const waiting = !!record && !active && !there && !thrown && record.operationId !== over && record.operationId !== ignored
    && (unresolved(record) || (record.transaction?.finality === "CONFIRMED" && now - Date.parse(record.at) < LISTING_MS));
  return {
    record,
    /** Sent and not listed yet: nothing else is to be proposed meanwhile. */
    onWay: waiting ? record : null,
    failed: !!record && !there && record.transaction?.finality === "FAILED",
    /** It was taken, and the ledger lists it no longer. */
    over: !!record && !there && over === record.operationId,
    /** The hash of the proposal made here, if this tab made one. */
    mine: made?.hash ?? null,
    note: (next: Made) => { keep(groupId, next); setMade(next); },
    /** For an answer that never came: the member chooses to go on, and the approval warns of the earlier one. */
    ignore: () => setIgnored(record?.operationId ?? ""),
  };
}

/** Asks the ledger about a sent operation until it is final, and keeps the answer. It draws nothing. */
export function Watch({ record }: { record: TrackedOperation }) {
  const transaction = useOutcome(record);
  // `useOutcome` keeps only an end; that nobody knows is kept too, so that it is said after a reload.
  useEffect(() => {
    if (transaction && transaction.finality !== record.transaction?.finality) track({ ...record, transaction });
  }, [transaction?.finality]);
  return null;
}

export const ON_ITS_WAY = "Your proposal is on its way";
export const onWayLine = (record: TrackedOperation): string => (record.executionId && record.transaction?.finality !== "UNKNOWN"
  ? "It can be signed once the ledger lists it."
  : "We don't know yet whether it was sent.");
