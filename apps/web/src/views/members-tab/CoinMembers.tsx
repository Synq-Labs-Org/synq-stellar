/**
 * Who is in a group that holds coins, what part each holds, and changing who the rules list. Leaving somebody out, adding
 * somebody and paying a former member out are all signed through `useRulesActions` and the approval sheet.
 */
import { Isolated } from "../../ui/Isolated.tsx";
import { useState, type ReactNode } from "react";
import type { AssetGroupDto, ChatEvent } from "@sync-stellar/schemas";
import { partOf } from "../../lib/asset-groups.ts";
import { dateTime } from "../../lib/network.ts";
import { shortAddress } from "../../lib/payments.ts";
import { useNow } from "../../lib/hooks.ts";
import type { PeopleLive } from "../../lib/usePeople.ts";
import { Pill } from "../../ui/components.tsx";
import type { Member, Names } from "../../types.ts";
import { ApprovalSheet } from "../asset-groups/ApprovalSheet.tsx";
import { AssetFailure } from "../asset-groups/parts.tsx";
import { useRulesActions } from "../asset-groups/useRulesActions.ts";
import { useGroupReads } from "../group/reads.tsx";
import { baseEntries } from "../Members.tsx";
import type { Entry, Part } from "./model.ts";
import { People } from "./People.tsx";

export interface CoinMembersProps {
  groupId: string; group: AssetGroupDto; me: string; members: readonly Member[]; names: Names; events: readonly ChatEvent[];
  isCreator: boolean; people?: PeopleLive | undefined;
}

export function CoinMembers({ groupId, group, me, members, names, events, isCreator, people }: CoinMembersProps) {
  const { balances, terms, holders, reload } = useGroupReads();
  const now = useNow(15_000);
  const member = members.find((m) => m.userId === me)?.smartAccount ?? "";
  const actions = useRulesActions({ where: { groupId, group, member }, people: members, terms: terms.data, holders: holders.data, names, now, onChanged: reload });
  const { approval, active } = actions;

  const whole = balances.data ? BigInt(balances.data.totalShares) : null;
  const held = holders.data?.holders ?? null;
  const addsUp = whole !== null && held !== null && held.reduce((sum, h) => sum + BigInt(h.sharesAtoms), 0n) <= whole;
  const sharesOf = (address: string | null, userId: string | null): bigint | null => {
    if (!addsUp) return null;
    const found = held!.find((h) => (address ? h.address === address : h.userId === userId));
    return BigInt(found?.sharesAtoms ?? "0");
  };
  const part = (address: string | null, userId: string | null): Part => {
    if (group.status !== "READY") return { kind: "none" };
    const shares = sharesOf(address, userId);
    if (shares !== null) return { kind: "known", shares, whole: whole!, text: partOf(shares, whole!) };
    return { kind: balances.loading || holders.loading ? "reading" : "unknown" };
  };
  const listed = (address: string | null) => !!active && active.members.some((m) => m.address === address);

  const entries: Entry[] = baseEntries({ groupId, members, people, me, events, part: (m) => part(m.smartAccount, m.userId) }).map((e) => {
    if (members.find((m) => m.userId === e.userId)?.private) e = { ...e, privatePart: true };
    if (e.standing !== "member" || !active || listed(e.address)) return e;
    return { ...e, standing: e.part.kind === "known" && e.part.shares > 0n ? "left-out" : "outside" };
  });
  // Who has left the chat and still holds a share, or is still named in the rules.
  const gone = new Map<string, string | null>();
  for (const h of held ?? []) if (h.sharesAtoms !== "0") gone.set(h.address, h.userId);
  for (const m of active?.members ?? []) if (!gone.has(m.address)) gone.set(m.address, m.userId);
  for (const [address, userId] of gone) {
    if (members.some((m) => m.smartAccount === address)) continue;
    entries.push({
      key: `former:${address}`, userId, name: userId ? names(userId) : shortAddress(address), you: false, standing: "former",
      part: part(address, userId), address,
    });
  }

  return (
    <>
      <AssetFailure error={holders.error} what="Who owns what" />
      <AssetFailure error={balances.error} what="Balances" />
      {approval && <ApprovalSheet {...approval} />}
      <People groupId={groupId} members={members} isCreator={isCreator} people={people} entries={entries} signing={!!approval}
        actions={(entry) => <RuleActions key={entry.key} entry={entry} groupId={groupId} actions={actions}
          termsError={terms.error} held={held} />} />
    </>
  );
}

function RuleActions({ entry, groupId, actions, termsError, held }: {
  entry: Entry; groupId: string; actions: ReturnType<typeof useRulesActions>; termsError: unknown;
  held: readonly { address: string; sharesAtoms: string; payableAt: string | null; member: boolean; approved: boolean }[] | null;
}) {
  const [sure, setSure] = useState(false);
  const { active, proposal, inRules, editMembers, now, nameOf, propose, payOut, former } = actions;
  if (entry.standing === "invited") return null;
  const out: ReactNode[] = [];
  if (entry.you && entry.part.kind !== "none") {
    out.push(<Pill key="out" kind="sur" href={`#/g/${groupId}/vault?leave`}>Take out</Pill>);
  }
  const address = entry.address;
  // Paying a former member out rests on who holds shares, not on the rules: it is offered also when those cannot be read.
  const pay: ReactNode[] = [];
  const holder = former.find((h) => h.address === address);
  if (holder) {
    const due = holder.payableAt !== null && Date.parse(holder.payableAt) <= now;
    pay.push(<p key="former">Until they sign the rules in force or their share is gone, the group pays no expenses.</p>);
    pay.push(due
      ? <Pill key="pay" kind="sur" onClick={() => payOut(holder.address, nameOf(holder.userId, holder.address), holder.sharesAtoms)}>Pay out to their own address</Pill>
      : <p key="from">{holder.payableAt ? `They can be paid out to their own address from ${dateTime(holder.payableAt)}.` : "They cannot be paid out now."}</p>);
  }
  if (termsError) {
    out.push(<p key="unread" role="status">The rules cannot be read just now, so nobody can be added or left out of them.</p>);
    return <>{out}{pay}</>;
  }
  if (!active || !address) return <>{out}{pay}</>;

  const inActive = active.members.some((m) => m.address === address);
  const inNext = proposal?.members.some((m) => m.address === address);
  // New rules whose time to sign has ended can never start, so they stop nobody from proposing others.
  const waiting = !!proposal && Date.parse(proposal.approvalDeadline) > now;
  if (waiting) {
    if (inRules || entry.you) {
      out.push(<p key="waiting" className="member-warning">
        {inActive && !inNext ? `New rules without ${entry.you ? "you" : "them"} wait for signatures.`
          : !inActive && inNext ? "New rules that add them wait for signatures."
            : "Other new rules wait for signatures. Who is in can change once those are settled."}
      </p>);
      out.push(<Pill key="see" kind="sur" href={`#/g/${groupId}/mandate`}>See the new rules</Pill>);
    }
  } else if (inRules && !entry.you && inActive) {
    const rest = active.members.filter((o) => o.address !== address);
    // As the rules' own page has it: everyone who stays has to be someone this app knows.
    if (rest.length > 0 && rest.every((o) => o.userId)) {
      const holds = held === null ? null : held.some((h) => h.address === address && h.sharesAtoms !== "0");
      out.push(sure ? (
        <div key="sure" className="member-actions">
          <p className="member-warning">
            <Isolated names={[entry.name]}>{holds === true ? `Everyone signs, ${entry.name} too. Their money stays theirs.`
              : holds === false ? `Everyone else signs. ${entry.name} holds no share, so they do not have to.`
                : `Everyone in the rules signs, and ${entry.name} too while they hold a share. Their money stays theirs.`}</Isolated>
          </p>
          <p>This changes the rules only. It does not remove them from the chat.</p>
          <p>Somebody with no share does not sign, and only those who stay can add them back.</p>
          <Pill kind="sur" onClick={() => propose("Propose rules without a member", rest.map((o) => ({ userId: o.userId!, address: o.address })), active,
            `The new rules leave ${entry.name} out. Nothing changes until everyone who must has signed.`)}>Ask everyone to sign</Pill>
          <button type="button" className="member-quiet" onClick={() => setSure(false)}>Keep</button>
        </div>
      ) : <button key="remove" type="button" className="member-quiet" onClick={() => setSure(true)}>Remove from the rules</button>);
    }
  } else if (inRules && !inActive && editMembers && entry.standing !== "former") {
    out.push(<Pill key="add" kind="sur" onClick={() => propose("Propose rules with a new member", [...editMembers, { userId: entry.userId!, address }], active,
      `The new rules add ${entry.name}. Nothing changes until everyone listed has signed.`)}>Add to the rules</Pill>);
  }
  return <>{out}{pay}</>;
}
