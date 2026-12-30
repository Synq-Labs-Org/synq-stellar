/** Groups on the orbit: the ones with a private part or something under way, and the list when there are several. */
import { api } from "../../../lib/api.ts";
import { assetApi } from "../../../lib/asset-groups-api.ts";
import { useGroupLook } from "../../../lib/group-look.ts";
import { useResource } from "../../../lib/hooks.ts";
import type { Private } from "../../../lib/private/hooks.ts";
import { isOver, needOf, type ActionView, type Snapshot } from "../../../lib/private/types.ts";
import { Orb } from "../../../ui/Orb.tsx";
import { Press } from "../parts/Bits.tsx";
import { Move } from "../parts/Move.tsx";
import type { Place } from "../parts/Orbit.tsx";
import { amountWords } from "../format.ts";
import { go, PRIVATE, to } from "../route.ts";
import "../private-moves.css";

const underWayOf = (snapshot: Snapshot, groupId: string): ActionView | null =>
  [snapshot.actions[`groupIn:${groupId}`], snapshot.actions[`groupOut:${groupId}`]].find((a) => a && !isOver(a.step)) ?? null;

/**
 * Under way first, then every group the server says knows this member by a private address. That is read from their
 * memberships, so it is the same on a device that has only just restored the words.
 */
function useGroups(snapshot: Snapshot) {
  const moving = Object.values(snapshot.actions)
    .filter((a) => a.groupId && (a.kind === "groupIn" || a.kind === "groupOut") && !isOver(a.step)).map((a) => a.groupId!);
  const list = useResource(`pv-groups:${snapshot.status}`, async (signal) => (snapshot.status === "ON" ? (await api("listGroups", { signal })).groups : null), 30_000);
  const ids = [...new Set([...moving, ...(list.data ?? []).filter((g) => g.private).map((g) => g.id)])];
  return { ids, read: !!list.data, nameOf: (id: string): string => list.data?.find((g) => g.id === id)?.name ?? "A group" };
}

function stateOf(action: ActionView): string {
  if (needOf(action.step) !== null && action.step !== "WAITING_FOR_RULES") return "Needs you";
  if (action.step === "WAITING_IN_QUEUE") return "Waiting in the queue";
  return action.kind === "groupIn" ? "Joining" : "Coming back";
}

function PlaceArt({ groupId }: { groupId: string }) {
  return <Orb look={useGroupLook(groupId)} size={80} />;
}

/**
 * This member's part in each group, in stroops; null where it could not be read. Read again when something under way in
 * a group ends, so that the orbit does not go on showing the group the money has left.
 */
function useParts(ids: readonly string[], snapshot: Snapshot): Map<string, bigint | null> {
  const moving = ids.filter((id) => underWayOf(snapshot, id)).join();
  const read = useResource(`pv-parts:${ids.join()}`, async (signal) => new Map(await Promise.all(ids.map(async (id) =>
    [id, await assetApi("assetBalances", { params: { id }, signal }).then((b) => BigInt(b.me.claim.xlmAtoms), () => null)] as const))), 30_000, moving);
  return read.data ?? new Map();
}

/** The group with most of this member's private money first; those not read keep their order, after the rest. */
export const byPart = (ids: readonly string[], parts: ReadonlyMap<string, bigint | null>): string[] => {
  const size = (id: string): bigint => parts.get(id) ?? -1n;
  return [...ids].sort((a, b) => (size(a) === size(b) ? 0 : size(a) > size(b) ? -1 : 1));
};

/** The place shows the group something is under way in, else the one holding most; with several it says how many. */
export function useGroupPlace(wallet: Private): { place: Place | null; under: { href: string; text: string } | null } {
  const { ids, nameOf } = useGroups(wallet.snapshot);
  const parts = useParts(ids, wallet.snapshot);
  const shown = ids.find((id) => underWayOf(wallet.snapshot, id)) ?? byPart(ids, parts)[0];
  if (!shown) return { place: null, under: null };
  const action = underWayOf(wallet.snapshot, shown);
  const part = parts.get(shown) ?? null;
  const sub = action ? stateOf(action) : part === null ? "Your part …" : `Your part ${amountWords(part, 1)}`;
  return {
    place: {
      slot: 3, href: ids.length > 1 ? to("groups") : to("group", shown), art: <PlaceArt groupId={shown} />,
      name: nameOf(shown), sub: ids.length > 1 && !action ? `${sub} · ${ids.length} groups` : sub,
    },
    under: action ? { href: to("group", shown), text: `${nameOf(shown)}: ${stateOf(action).toLowerCase()}` } : null,
  };
}

export function Groups({ wallet }: { wallet: Private }) {
  const { ids, read, nameOf } = useGroups(wallet.snapshot);
  const parts = useParts(ids, wallet.snapshot);
  return (
    <Move title="Your private parts" line={ids.length ? "Groups that know you by a private address." : read ? "No group knows you by a private address." : "Reading your groups…"}
      actions={<Press kind="ghost" onClick={() => go(PRIVATE)}>Back</Press>}>
      <ul className="pv-people">
        {byPart(ids, parts).map((id) => {
          const action = underWayOf(wallet.snapshot, id);
          return <li key={id}><a href={to("group", id)}><span className="pv-mini" aria-hidden="true"><PlaceArt groupId={id} /></span><bdi>{nameOf(id)}</bdi><small>{action ? stateOf(action) : parts.get(id) == null ? "" : amountWords(parts.get(id)!, 1)}</small></a></li>;
        })}
      </ul>
    </Move>
  );
}
