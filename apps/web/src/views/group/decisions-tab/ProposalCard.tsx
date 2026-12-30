/**
 * Rules waiting to take effect. The words for what they change come from the signed bytes; the signatures are the
 * server's list. Signing goes through the approval sheet, which shows every term again before the passkey.
 */
import type { ReactNode } from "react";
import type { AssetHolders, AssetTermsView } from "@sync-stellar/schemas";
import type { AssetParams } from "../../../lib/asset-groups-params.ts";
import { waitingWords } from "../../../lib/asset-groups-rules.ts";
import { dateTime } from "../../../lib/network.ts";
import { Notice, Pill } from "../../../ui/components.tsx";
import { Isolated } from "../../../ui/Isolated.tsx";
import { Icon } from "../../../ui/icons.tsx";
import { RingFace } from "../parts.tsx";
import { PoolRows } from "../pools/PoolRows.tsx";
import { poolChange } from "../pools/words.ts";
import { AssetFailure } from "../../asset-groups/parts.tsx";
import { RulesWords } from "../../asset-groups/RulesWords.tsx";
import { AgreedRows } from "./Figures.tsx";
import { agreedRows, changes, day, type Change } from "./plain.ts";
import { RulesSheet } from "./RulesSheet.tsx";

export interface ProposalCardProps {
  proposal: NonNullable<AssetTermsView["proposal"]>;
  /** Null when the rules in force are the first ones to come, or cannot be read. */
  before: AssetParams | null;
  first: boolean;
  params: AssetParams | null;
  unreadable: boolean;
  me: string;
  holders: AssetHolders | null;
  nameOf: (userId: string | null, address: string) => string;
  named: (address: string) => string;
  now: number;
  canSign: boolean;
  /** With the rows the signing sheet shows beside its own. */
  onSign: (facts?: [string, string][]) => void;
  onStart: () => void;
  /** What asks again for rules that ran out of time. */
  again?: ReactNode;
  starting: boolean;
  block: { problems: string[]; retryable: boolean } | null;
  startError: unknown;
}

const joinNames = (names: readonly string[]): string =>
  names.length > 3 ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more` : names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0] ?? "";

function Lines({ found, names }: { found: readonly Change[]; names: readonly string[] }) {
  const words = (text: string) => <Isolated names={names}>{text}</Isolated>;
  const [one] = found;
  if (found.length === 1 && one!.from !== undefined) {
    return (
      <>
        <p className="decide-what">{words(one!.label)}</p>
        <p className="decide-change" data-long={`${one!.from}${one!.to}`.length > 24 || undefined}>
          <span className="sr-only">from </span><s>{words(one!.from)}</s>
          <Icon name="right" size={20} />
          <span className="sr-only">to </span><span>{words(one!.to!)}</span>
        </p>
      </>
    );
  }
  // Four lines, and more where more than four are weighty: none of those is folded away.
  const shown = Math.max(4, found.filter((c) => c.risk).length);
  return (
    <ul className="decide-changes">
      {found.slice(0, shown).map((c, i) => (
        <li key={i}>
          <span>{words(c.label)}{c.looser && <> <em className="decide-looser">Looser</em></>}</span>
          {c.from !== undefined && <span><s>{words(c.from)}</s> <span aria-hidden="true">→</span><span className="sr-only">becomes</span> {words(c.to!)}</span>}
        </li>
      ))}
      {found.length > shown && <li><span>And {found.length - shown} more. Read every rule.</span></li>}
    </ul>
  );
}

export function ProposalCard(p: ProposalCardProps) {
  const { proposal, first, params, before, me, holders, named, nameOf, now } = p;
  const signed = proposal.members.filter((m) => m.approved).length;
  const total = proposal.members.length;
  const listed = total > 0 && signed === total;
  const mine = proposal.members.find((m) => m.address === me);
  const listedAddresses = new Set(proposal.members.map((m) => m.address));
  const outsideRead = Array.isArray(proposal.outsideHolders);
  // proposal.outsideHolders is the source; holders is only in addition (stale or failed holders never hides one).
  const outsideMap = new Map<string, { address: string; userId: string | null; member: boolean | null; approved: boolean | undefined }>();
  for (const h of proposal.outsideHolders ?? []) {
    if (listedAddresses.has(h.address)) continue;
    outsideMap.set(h.address, { address: h.address, userId: null, member: null, approved: h.approved });
  }
  for (const h of holders?.holders ?? []) {
    if (h.sharesAtoms === "0" || listedAddresses.has(h.address)) continue;
    const prev = outsideMap.get(h.address);
    outsideMap.set(h.address, { address: h.address, userId: h.userId, member: h.member, approved: prev?.approved });
  }
  const outside = [...outsideMap.values()];
  const expired = Date.parse(proposal.approvalDeadline) <= now;
  const unsigned = proposal.members.filter((m) => !m.approved).map((m) => (m.address === me ? "you" : nameOf(m.userId, m.address)));
  // The contract also asks whoever holds shares; whether anyone outside the rules must sign is only known when outsideHolders was read.
  const unread = !first && !outsideRead;
  const waited = outside.filter((h) => h.approved !== true);
  const unseen = waited.filter((h) => h.approved === undefined);
  const all = listed && waited.length === 0 && !unread;
  /** A holder the rules in force list and the new ones leave out: nothing starts without that signature. */
  const needed = waited.some((h) => h.member === true);
  const maybeNeeded = !needed && waited.some((h) => h.member === null);
  const mineOutside = outside.find((h) => h.address === me);
  const called = (list: typeof outside) => joinNames(list.map((h) => (h.address === me ? "You" : nameOf(h.userId, h.address))));
  const alone = (list: typeof outside) => list.length === 1 && list[0]!.address !== me;
  const found = params && before ? changes(before, params, named) : null;
  /** Every name a sentence on this card may hold. */
  const written = [
    ...proposal.members.map((m) => nameOf(m.userId, m.address)), ...outside.map((h) => nameOf(h.userId, h.address)),
    ...[...(before?.members ?? []), ...(params?.members ?? [])].map(named),
  ];
  const fixed = found?.filter((c) => c.fixed) ?? [];
  const refused = fixed.some((c) => c.fixed === "refused");
  const maySign = p.canSign && !expired && !refused;
  const pool = params && before && found && !fixed.length ? poolChange(before, params, found) : null;
  const title = pool ? pool.title : !params ? "New rules" : first ? "The first rules"
    : !found ? "New rules" : fixed.length ? "These rules cannot be right" : found.every((c) => c.renewal) ? "Renew the rules" : found.length === 1 ? found[0]!.title : `${found.length} things change`;
  const kick = pool && expired ? "Ran out of time" : all ? "Everyone signed" : maySign ? "Waiting for you" : listed ? "Everyone listed signed" : mine?.approved || mineOutside?.approved === true ? "You signed" : "Waiting for others";
  return (
    <section className="decide-card" data-mine={maySign ? "" : undefined} aria-label={kick}>
      <p className="decide-kick">{kick}</p>
      <h2><Isolated names={written}>{title}</Isolated></h2>
      {p.unreadable && <Notice tone="error">These rules cannot be read from what would be signed, so this app does not show or sign them.</Notice>}
      {fixed.length > 0 && (
        <Notice tone="error">
          These rules change {joinNames(fixed.map((c) => c.label.charAt(0).toLowerCase() + c.label.slice(1)))}, which a group&apos;s rules can never change. Do not sign them.
        </Notice>
      )}
      {pool ? <PoolRows change={pool} expired={expired} /> : found && found.length > 0 && <Lines found={found} names={written} />}
      {first && params && <AgreedRows rows={agreedRows(params)} />}
      {params && before && <p className="muted decide-end">New rules end {day(Number(params.expiresAt) * 1000)}.</p>}
      <ul className="decide-faces" aria-label="Signatures">
        {proposal.members.map((m) => {
          const name = m.address === me ? "You" : nameOf(m.userId, m.address);
          return (
            <li key={m.address} title={name}>
              <RingFace person={{ userId: m.userId ?? m.address, displayName: nameOf(m.userId, m.address) }} size={40} signed={m.approved} dim={!m.approved} />
              <bdi>{name}</bdi>
              <span className="sr-only">{m.approved ? "Signed" : "Not signed yet"}</span>
            </li>
          );
        })}
      </ul>
      <p className="muted" role="status">
        {signed} of {total} {outside.length > 0 || unread ? "listed signed" : "signed"}{!listed && unsigned.length > 0 && <>, waiting for <Isolated names={written}>{joinNames(unsigned)}</Isolated></>}
        {unseen.length > 0 && `. ${unseen.length} more ${unseen.length === 1 ? "holds" : "hold"} shares; whether they signed is not shown.`}
        {unseen.length === 0 && outside.length > waited.length && <>. <Isolated names={written}>{called(outside.filter((h) => h.approved === true))}</Isolated>, holding shares, signed too</>}
        {unread && ". Whether anyone else holds shares is not known."}
      </p>
      {waited.length > 0 && (
        <p className="decide-warn">
          <Isolated names={written}>{called(waited)}</Isolated>{" "}{alone(waited) ? "is" : "are"} left out and still
          {alone(waited) ? " holds" : " hold"} shares, so must sign too.{" "}
          {needed ? "These rules cannot take effect without their signature."
            : maybeNeeded ? "If they are in the rules in force, these rules cannot take effect without their signature; otherwise they can hold them back for 7 days."
              : "They can hold these rules back for 7 days, not longer."}
        </p>
      )}
      {expired ? <p className="decide-warn">The time to sign has ended.</p> : <p className="muted decide-end">Sign by {dateTime(proposal.approvalDeadline)}.</p>}
      {p.again}
      <div className="decide-acts">
        {maySign && <Pill kind="pri" onClick={() => p.onSign(pool?.facts)}>Sign these rules</Pill>}
        {listed && !refused && <Pill kind={maySign ? "sur" : "pri"} disabled={p.starting} onClick={p.onStart}>{first ? "Finish opening" : "Start the new rules"}</Pill>}
        <RulesSheet>
          {params && <RulesWords params={params} written={proposal.termsText} before={before} nameOf={named} now={now} />}
          {!params && <p className="muted">These rules cannot be read.</p>}
          {waitingWords(first).map((w) => <p className="muted" key={w}>{w}</p>)}
          <p className="decide-ref">Rules reference <code>{proposal.hash}</code></p>
        </RulesSheet>
      </div>
      <details className="decide-until">
        <summary>Until everyone signs</summary>
        {waitingWords(first).map((w) => <p key={w}>{w}</p>)}
      </details>
      {p.block && (
        <Notice tone="error">
          <ul>{p.block.problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
          {p.block.retryable && <button type="button" onClick={p.onStart}>Try again</button>}
        </Notice>
      )}
      <AssetFailure error={p.startError} what="Putting the rules into effect" />
    </section>
  );
}
