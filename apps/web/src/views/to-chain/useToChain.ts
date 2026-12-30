/** What the wallet knows of USDC sent to other chains: where it may go now, and the member's own transfers. */
import { useEffect, useState } from "react";
import type { Departure, DepartureList } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../../lib/api.ts";
import { useResource } from "../../lib/hooks.ts";

/** The passkey signed and the money may move, or has: watched closely until it arrives. */
export const MOVING: ReadonlySet<Departure["state"]> = new Set(["APPROVING", "BURNING", "BURNED", "ATTESTED"]);

export interface ToChainState {
  chains: DepartureList["chains"];
  departures: Departure[];
  loading: boolean;
  /** The list could not be read now, for another reason than the server not having it. */
  failed: unknown;
  shown: boolean;
  reload: () => void;
}

export function useToChain(on: boolean): ToChainState {
  const [watching, setWatching] = useState(false);
  const read = useResource(`to-chain-${on}`, async (signal) => (on ? api("myDepartures", { signal }) : null), watching ? 4000 : 30_000);
  const off = read.error instanceof ApiFailure && read.error.code === "CAPABILITY_UNAVAILABLE";
  // The last list stays while a later read fails, so that money on its way does not vanish from the screen.
  const [last, setLast] = useState<DepartureList | null>(null);
  useEffect(() => { if (read.data) setLast(read.data); }, [read.data]);
  const data = read.data ?? (read.error && !off ? last : null);
  const departures = data?.departures ?? [];
  const busy = departures.some((d) => MOVING.has(d.state));
  useEffect(() => setWatching(busy), [busy]);
  return {
    chains: data?.chains ?? [], departures, loading: on && !read.data && read.loading && !last, failed: off ? null : read.error,
    shown: (data?.chains.length ?? 0) > 0 || departures.some((d) => d.state !== "ARRIVED" && d.state !== "APPROVE"), reload: read.reload,
  };
}
