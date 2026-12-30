/** What the wallet page knows of money coming from another chain: the server's list, this browser's record, and both together. */
import { useEffect, useRef, useState } from "react";
import type { ArrivalSourceOffer, ArrivalStatus, MyArrivals } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../../lib/api.ts";
import { readKept, report, setAside, watchKept, type Kept } from "../../lib/fromChain.ts";
import { useResource } from "../../lib/hooks.ts";

export type Arrival = MyArrivals["arrivals"][number];

/** Nothing more will happen to these. */
export const ENDED: ReadonlySet<ArrivalStatus["state"]> = new Set(["CREDITED", "RECOVERED", "PAID_WITHOUT_CREDIT"]);

export type Current =
  | { kind: "none" }
  /** Something is kept here, or on the server, that could not be read: nothing new is offered beside it. */
  | { kind: "unreadable" }
  | { kind: "kept"; kept: Kept; server: Arrival | null }
  /** Started on another device or before this browser's storage was cleared. */
  | { kind: "elsewhere"; server: Arrival };

export interface FromChainState {
  sources: ArrivalSourceOffer[];
  current: Current;
  arrivals: Arrival[];
  /** The list has not answered yet. */
  loading: boolean;
  /** The list failed for another reason than the server not having it. */
  failed: unknown;
  /** Whether there is anything to open: something to offer, or something under way. */
  shown: boolean;
  reload: () => void;
}

export function useFromChain(account: string | null): FromChainState {
  const [, setWritten] = useState(0);
  useEffect(() => watchKept(() => setWritten((n) => n + 1)), []);
  const kept = account ? readKept(account) : null;
  const [watching, setWatching] = useState(false);
  const read = useResource(`from-chain-${account}`, async (signal) => (account ? api("myArrivals", { signal }) : null), watching ? 5000 : 30_000);
  const off = read.error instanceof ApiFailure && read.error.code === "CAPABILITY_UNAVAILABLE";
  // The last list stays while a later read fails, so that a transfer under way does not vanish from the screen.
  const [last, setLast] = useState<{ account: string; data: MyArrivals } | null>(null);
  useEffect(() => { if (account && read.data) setLast({ account, data: read.data }); }, [account, read.data]);
  const data = read.data ?? (read.error && !off && last && last.account === account ? last.data : null);
  const arrivals = data?.arrivals ?? [];

  let current: Current = { kind: "none" };
  if (account) {
    const done = setAside(account);
    if (kept === "unreadable") current = { kind: "unreadable" };
    else if (kept) current = { kind: "kept", kept, server: arrivals.find((a) => a.id === kept.id) ?? null };
    else {
      const other = arrivals.find((a) => !done.has(a.id) && !ENDED.has(a.state));
      if (other) current = { kind: "elsewhere", server: other };
      // Where transfers are offered and the list cannot be read now, nothing new is offered beside what it might hold.
      else if (read.error && !off && last?.data.sources.length) current = { kind: "unreadable" };
    }
  }
  const busy = current.kind === "kept" || current.kind === "elsewhere";
  useEffect(() => setWatching(busy), [busy]);

  // A hash kept here that the server does not name yet is told to it again: an answer may have been lost.
  const untold = current.kind === "kept" && current.kept.phase === "sent" && current.kept.burnHash
    && !current.server?.sources.some((s) => s.txHash === current.kept.burnHash) ? { id: current.kept.id, hash: current.kept.burnHash } : null;
  const round = read.data;
  const { reload } = read;
  // Not more than once a minute for the same hash, so that a hash not taken does not use up what may be named.
  const told = useRef<{ hash: string; at: number } | null>(null);
  useEffect(() => {
    if (!untold || (told.current?.hash === untold.hash && Date.now() - told.current.at < 60_000)) return;
    told.current = { hash: untold.hash, at: Date.now() };
    void report(untold.id, untold.hash).then(reload, () => { /* asked again later */ });
    // Once per answer from the server, and once when the hash first appears.
  }, [untold?.id, untold?.hash, round, reload]);

  return {
    sources: data?.sources ?? [], current, arrivals, loading: !!account && !read.data && read.loading && !last,
    failed: off ? null : read.error, shown: (data?.sources.length ?? 0) > 0 || busy || kept === "unreadable", reload,
  };
}
