/** Who is in a group of the earlier kind, or one not set up yet, and what part of its vault each holds. */
import { apartFromReader } from "../lib/names.ts";
import { api } from "../lib/api.ts";
import type { ChatEvent, VaultShares } from "@sync-stellar/schemas";
import { percent } from "../lib/amount.ts";
import { expired } from "../lib/invitations.ts";
import { useResource } from "../lib/hooks.ts";
import type { PeopleLive } from "../lib/usePeople.ts";
import type { Member } from "../types.ts";
import { DataClass } from "../ui/strategies/parts.tsx";
import { joinedAt, type Entry, type Part } from "./members-tab/model.ts";
import { People } from "./members-tab/People.tsx";

/** A member's part of all the vault's shares, cut and never rounded up. Null when the read is missing or does not add up. */
export function shareOf(read: VaultShares | null, userId: string): string | null {
  if (!read || read.totalShares === null) return null;
  const all = BigInt(read.totalShares);
  const mine = read.members.find((m) => m.userId === userId);
  if (!mine || read.members.reduce((sum, m) => sum + BigInt(m.shares), 0n) > all) return null;
  return percent(all === 0n ? 0 : Number((BigInt(mine.shares) * 1_000_000n) / all) / 100);
}

/** The members and those invited, as the page shows them, before any part is read. */
export function baseEntries({ groupId, members, people, me, events, part }: {
  groupId: string; members: readonly Member[]; people?: PeopleLive | undefined; me?: string | undefined; events?: readonly ChatEvent[] | undefined;
  part: (member: Member) => Part;
}): Entry[] {
  const contact = (userId: string) => people?.data?.contacts.find((c) => c.userId === userId);
  const joined: Entry[] = members.map((m) => ({
    key: m.userId, userId: m.userId, name: m.displayName, you: m.userId === me, standing: "member", role: m.role, part: part(m), address: m.smartAccount,
    photo: contact(m.userId)?.photo ?? null, chatId: contact(m.userId)?.chatId ?? null, joined: joinedAt(events ?? [], m.userId),
  }));
  const invited: Entry[] = (people?.data?.sentInvitations ?? [])
    .filter((i) => i.groupId === groupId && !expired(i.expiresAt) && !members.some((m) => m.userId === i.person.userId))
    .map((i) => ({
      key: `invited:${i.invitationId}`, userId: i.person.userId, name: apartFromReader(i.person.displayName, i.person.username), you: false, standing: "invited", part: { kind: "none" },
      address: null, photo: i.person.photo, until: i.expiresAt,
    }));
  return [...joined, ...invited];
}

/** `money` is what stands in for the vault's shares for a group that has none to read. */
export function Members({ groupId, members, isCreator, people, me, events, money = "vault" }: {
  groupId: string; members: readonly Member[]; isCreator: boolean; people?: PeopleLive | undefined; me?: string; events?: readonly ChatEvent[];
  money?: "vault" | "none" | "reading" | "unread";
}) {
  // The read the map draws the shares from.
  const shares = useResource(`shares:${groupId}:${money}`, async (signal) => (money === "vault" ? api("vaultShares", { params: { id: groupId }, signal }) : null), 30_000);
  const part = (m: Member): Part => {
    if (money !== "vault") return { kind: money === "unread" ? "unknown" : money };
    const text = shareOf(shares.data, m.userId);
    if (text === null) return { kind: shares.loading ? "reading" : "unknown" };
    const read = shares.data!;
    return { kind: "known", text, shares: BigInt(read.members.find((x) => x.userId === m.userId)!.shares), whole: BigInt(read.totalShares!) };
  };
  return (
    <>
      {shares.data?.evidence.startsWith("LOCAL") && <p><DataClass evidence={shares.data.evidence} /></p>}
      <People groupId={groupId} members={members} isCreator={isCreator} people={people}
        entries={baseEntries({ groupId, members, people, me, events, part })} />
    </>
  );
}
